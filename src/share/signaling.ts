// 信令客户端：把 Rust 侧的信令服务包装成「房间 + 成员 + 收发」。
//
// 形态对齐 piik：房主自带服务端（`provider=local`），观众直连它或自建中继
// （`provider=relay`）。上层（`index.ts` / `host.ts` / `viewer.ts`）只看到
// 「对端 id + 负载字符串」，不关心底下是房主自己还是在连别人的服务端。
//
// 与旧实现的区别：信令不再借用 TeamSpeak 聊天通道。那条路有长度上限和服务器
// 泛洪保护（超配额的消息被静默丢弃），一条几 KB 的 SDP 要切片，任意一片丢了就
// 永远拼不齐——这正是「一直卡在正在连接共享者」的根因。WebSocket 一条 offer 就是一个帧。

import { isTauri, listenEvent, protocol } from '../protocol'
import { isPrivateSignalUrl, isRelayUrl, relaySocketUrl, shareConfig } from './config'
import type { LinkPeer, LinkStatus, ShareProvider } from './types'

export const EMPTY_LINK: LinkStatus = {
  provider: 'relay',
  phase: 'off',
  room: '',
  selfId: '',
  hostId: '',
  peers: [],
  url: '',
  port: 7980,
  lanIp: '',
  error: null,
}

/** Rust DTO 原样形状：role/phase/provider 都是字符串，在这里收敛成联合类型。 */
export type IncomingLink = {
  provider?: string
  phase?: string
  role?: string
  /** 本机是不是就是信令服务端（房主监听端口）。中继模式下房主也是远端成员。 */
  localServer?: boolean
  room: string
  selfId: string
  hostId: string
  peers: Array<{ id: string; name: string; role: string; me: boolean }>
  url: string
  port: number
  lanIp: string
  error: string | null
}

export interface LinkHandlers {
  signal: (from: string, payload: string) => void
  link: (status: LinkStatus) => void
  peers: (peers: LinkPeer[]) => void
  log: (line: string) => void
}

/** 房间名：显式配置优先，其次由调用方传入（邀请码/频道派生），最后兜底 lobby。 */
export function roomFor(hint = '', respectExplicit = true): string {
  const config = shareConfig.get()
  // 观众加入时必须用邀请码里的房间号：设置页里的「房间名」是给房主开房用的，
  // 让 YAML 式的全局配置覆盖邀请码，只会把人导到一个空房间。
  const explicit = respectExplicit ? config.relayRoom.trim() : ''
  const raw = explicit || hint || 'lobby'
  return raw
    .replace(/[^A-Za-z0-9-]/g, '')
    .slice(0, 32) || 'lobby'
}

export class ShareLink {
  private handlers: LinkHandlers | null = null
  private status: LinkStatus = { ...EMPTY_LINK }
  private disposers: Array<() => void> = []
  private started = false
  /** 上一次推送的状态指纹，用于去重 */
  private lastKey = ''
  /** 状态轮询定时器：事件推送不可靠时的兜底 */
  private timer: number | null = null

  get current(): LinkStatus {
    return this.status
  }

  get provider(): ShareProvider {
    return shareConfig.get().provider
  }

  /** 能收发信令了吗。房主只要端口开着就算就绪（`listening`），观众要真正进房。 */
  get ready(): boolean {
    return this.status.phase === 'ready' || this.status.phase === 'listening'
  }

  /** 本机在房间里 id（房主模式由本地服务端分配，观众模式由对端分配） */
  get selfId(): string {
    return this.status.selfId
  }

  get selfName(): string {
    return this.status.peers.find((peer) => peer.id === this.status.selfId)?.name ?? ''
  }

  /** 房间里的其他成员 */
  peers(): LinkPeer[] {
    return this.status.peers.filter((peer) => peer.id !== this.status.selfId)
  }

  peerId(peer: LinkPeer): string {
    return peer.id
  }

  async start(handlers: LinkHandlers): Promise<void> {
    this.handlers = handlers
    if (!isTauri) {
      this.status = { ...EMPTY_LINK }
      handlers.link(this.status)
      return
    }
    if (this.started) return
    this.started = true
    try {
      this.disposers.push(
        await listenEvent<IncomingLink>('ts://share-signal-state', (payload) => this.onLink(payload)),
        await listenEvent<{ from: string; data: string }>('ts://share-signal', (payload) => {
          if (!payload || typeof payload.data !== 'string') return
          this.handlers?.signal(String(payload.from), payload.data)
        }),
        await listenEvent<LinkPeer[]>('ts://share-session-roster', (peers) => {
          if (!Array.isArray(peers)) return
          this.status = { ...this.status, peers }
          this.handlers?.link(this.status)
          this.handlers?.peers(this.peers())
        }),
        await listenEvent<string>('ts://share-log', (line) => {
          if (typeof line === 'string' && line) this.handlers?.log(line)
        }),
      )
    } catch {
      // 事件通道不可用时仍查一次状态，避免整页卡在初始态。
    }
    await this.refresh()
    // 状态推送（`ts://share-signal-state`）在 WebView 里并不可靠：实测成员表和
    // 信令帧都能到，唯独状态帧不到，前端会永远停在「正在连接房主」。
    // 用低频轮询兜底，代价是每 1.5s 一次本地命令调用（去重后不会引起重渲染）。
    // **只在房间里才轮询**：没有房间时状态不会变，空转的定时器纯属浪费。
    this.syncTimer()
  }

  /** 按需启停状态轮询：有房间才开，房间关掉立刻停。 */
  private syncTimer() {
    const needed = this.status.phase !== 'off'
    if (needed && this.timer == null) {
      this.timer = window.setInterval(() => void this.refresh(), 1500)
      return
    }
    if (!needed && this.timer != null) {
      window.clearInterval(this.timer)
      this.timer = null
    }
  }

  stop() {
    if (this.timer != null) {
      window.clearInterval(this.timer)
      this.timer = null
    }
    for (const dispose of this.disposers) dispose()
    this.disposers = []
    this.started = false
    this.handlers = null
  }

  async refresh() {
    if (!isTauri) return
    const status = await protocol.shareSignalStatus().catch(() => null)
    if (status) this.onLink(status)
  }
  /**
   * 按角色开房间。
   *
   * - 房主（`provider=local`）：本机监听 `signalPort`，房间名来自邀请码；
   * - 房主（`provider=relay`）：仍然是房主，但把服务端换成公网中继地址；
   * - 观众：`url` 来自邀请码（房主那张卡会显示自己的地址）。
   *
   * 三条路都在返回前等到真正就绪：中继模式下 `share_signal_start` 只是发起连接，
   * 不等握手的话上层立刻「开始共享」会判定控制面没准备好。
   */
  async host(room: string, name: string, pin: string): Promise<LinkStatus> {
    const config = shareConfig.get()
    const url = config.provider === 'relay' ? relaySocketUrl(config.relayUrl) : null
    if (config.provider === 'relay' && !isRelayUrl(config.relayUrl)) {
      throw new Error('relay/offline|还没有配置公网中继地址')
    }
    // 自建中继时房主也要以 host 身份加入同一个房间。
    const status: IncomingLink = await protocol.shareSignalStart({
      role: 'host',
      room: roomFor(room),
      name,
      pin,
      url: url || null,
      port: config.provider === 'relay' ? null : config.signalPort,
    })
    this.onLink(status)
    return this.waitForReady()
  }

  async join(room: string, url: string, name: string, pin: string): Promise<LinkStatus> {
    const status: IncomingLink = await protocol.shareSignalStart({
      role: 'viewer',
      room: roomFor(room, false),
      name,
      pin,
      url: relaySocketUrl(url),
      port: null,
    })
    this.onLink(status)
    return this.waitForReady()
  }

  async leave() {
    await protocol.shareSignalStop().catch(() => {})
    this.status = { ...EMPTY_LINK }
    this.lastKey = ''
    this.handlers?.link(this.status)
    this.syncTimer()
  }

  /**
   * 等控制面真正就绪（`ready` / `listening`）。
   *
   * **中继模式下必须等**：`share_signal_start` 只是发起连接就立刻返回 `joining`，
   * 握手结果要等 WebSocket 收到 `welcome` 之后才落到状态里。不等的话
   * `host.start()` 的 `ready()` 判定必然失败，表现为「点开始共享 → 控制面尚未就绪」。
   * 本机信令是同步 bind 端口，返回即 `listening`，所以这条等待对它没有副作用。
   *
   * 失败（`error`）或超时都会抛出带 `scope/reason|消息` 的错误，由调用方分类。
   */
  async waitForReady(timeoutMs = 8_000): Promise<LinkStatus> {
    if (!isTauri) return this.status
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const phase = this.status.phase
      if (phase === 'ready' || phase === 'listening') return this.status
      if (phase === 'error') {
        throw new Error(this.status.error || 'relay/offline|信令服务拒绝了这次连接')
      }
      if (Date.now() >= deadline) {
        throw new Error('relay/offline|连接信令服务超时，请检查网络或中继地址')
      }
      await new Promise((resolve) => window.setTimeout(resolve, 120))
      // 事件推送在 WebView 里不可靠，这里主动查一次，别只等 `ts://share-signal-state`。
      await this.refresh()
    }
  }

  async send(to: string, payload: string): Promise<void> {
    await protocol.shareSignalSend(to, payload)
  }

  private onLink(raw: IncomingLink) {
    // 同一份状态可能来自三条通道（命令返回值、事件推送、轮询刷新）：
    // 用序列化结果去重，避免每秒几次无意义的重渲染。
    const key = JSON.stringify(raw)
    if (key === this.lastKey) return
    this.lastKey = key
    // Rust 的 DTO 用字符串表示 phase/provider：在这里收敛成联合类型，别处不再判断。
    const phase = raw.phase === 'ready'
      ? 'ready'
      : raw.phase === 'listening'
        ? 'listening'
        : raw.phase === 'joining'
          ? 'joining'
          : raw.phase === 'error'
            ? 'error'
            : 'off'
    const status: LinkStatus = {
      ...EMPTY_LINK,
      ...raw,
      // Rust 的 DTO 没有 `provider` 字段，只有 `localServer`（本机是不是服务端）。
      // 之前这里读 `raw.provider`，永远是 undefined → 恒判成 `local`，
      // 中继房间在界面上会被显示成「本机信令」。
      // 房主自己监听端口一定是本机；否则按地址判：内网地址是「房主自带服务端」，
      // 公网地址是中继（观众连房主的内网地址时也归到本机那一类）。
      provider:
        raw.localServer === true || (raw.url ? isPrivateSignalUrl(raw.url) : false)
          ? 'local'
          : 'relay',
      phase,
      peers: Array.isArray(raw.peers)
        ? raw.peers.map((peer) => ({
            id: peer.id,
            name: peer.name,
            role: peer.role === 'host' ? ('host' as const) : ('viewer' as const),
            me: Boolean(peer.me),
          }))
        : [],
      port: Number(raw.port) || 0,
    }
    this.status = status
    this.handlers?.link(status)
    this.handlers?.peers(this.peers())
    this.syncTimer()
  }
}
