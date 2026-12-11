// 屏幕共享的唯一入口（单例）。
//
// 结构与 piik 对齐：
// - **房间**：房主自带信令服务端（`provider=local`），观众用邀请码里的地址连上来；
//   也可以把地址换成自建中继（`provider=relay`）。房间成员由信令服务维护。
// - **会话**：谁在共享、谁在看、暂停与否都在前端 `host.ts` / `viewer.ts`；
//   共享者发 offer，观众回 answer（与 piik 同方向）。
// - **媒体**：WebRTC P2P，画面不经过信令服务。
//
// 会话列表必须可重播（`probe` → `announce`），否则后进房间的人看不到已有共享；
// 房间断开（房主关掉、服务端挂掉）必须同时收尾共享与观看。

import { isTauri, listenEvent, protocol } from '../protocol'
import { shareConfig } from './config'
import { classifyShareFailure } from './failure'
import { HostShare, type ShareSourceSelection } from './host'
import { EMPTY_LINK, ShareLink, roomFor, type IncomingLink } from './signaling'
import { normalizeQuality } from './quality'
import { decodeSignal, encodeSignal, type SignalMessage } from './signals'
import type {
  HostState,
  ShareCaptureSource,
  ShareFailure,
  ShareProvider,
  ShareQuality,
  ShareSessionInfo,
  ShareState,
  StartShareOptions,
  ViewerState,
} from './types'
import { ViewShare } from './viewer'

const emptyHost = (): HostState => ({
  phase: 'idle',
  paused: false,
  session: null,
  source: null,
  stream: null,
  stats: null,
  encode: null,
  viewers: [],
  audioError: null,
  failure: null,
})

const emptyViewer = (): ViewerState => ({
  stage: 'idle',
  sid: null,
  hostId: null,
  hostName: '',
  stream: null,
  transport: null,
  audioMuted: false,
  needsPlay: false,
  localPaused: false,
  retries: 0,
  failure: null,
})

/** 房间号：邀请码里带的短码，默认随机生成（与 TeamSpeak 频道无关）。 */
function randomRoom(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = new Uint8Array(6)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('')
}

class ShareClient {
  private state: ShareState = {
    link: { ...EMPTY_LINK },
    provider: shareConfig.get().provider,
    host: emptyHost(),
    viewer: emptyViewer(),
    peers: [],
    remote: [],
    sources: [],
    windows: [],
    logs: [],
  }

  private listeners = new Set<() => void>()
  private link = new ShareLink()
  private started = false
  private disposers: Array<() => void> = []
  private lastProbeAt = 0
  private announceTimer: number | null = null
  /** 本轮的房间号：房主是开出来的，观众是加入的。 */
  private room = ''
  private nickname = 'RaySpeak'

  private host = new HostShare({
    patch: (patch) => this.patchHost(patch),
    send: (to, message) => this.send(to, message),
    selfId: () => this.link.selfId,
    selfName: () => this.link.selfName || this.nickname,
    ready: () => this.link.ready,
    peerName: (id) => this.state.link.peers.find((peer) => peer.id === id)?.name ?? '',
    applyQuality: (quality) => shareConfig.setQuality(quality),
    log: (line) => this.log(line),
  })

  private viewer = new ViewShare({
    patch: (patch) => this.patchViewer(patch),
    send: (to, message) => this.send(to, message),
    selfName: () => this.link.selfName || this.nickname,
    log: (line) => this.log(line),
  })

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = () => this.state

  get active(): boolean {
    return Boolean(this.state.host.session || this.state.viewer.sid)
  }

  get remoteCount(): number {
    return this.state.remote.length
  }

  get ready(): boolean {
    return this.link.ready
  }

  /** 当前房间号（没有房间时是空串） */
  get roomCode(): string {
    return this.room || this.state.link.room
  }

  setNickname(name: string) {
    const trimmed = name.trim()
    if (trimmed) this.nickname = trimmed.slice(0, 24)
  }

  private set(patch: Partial<ShareState>) {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }

  private patchHost(patch: Partial<HostState>) {
    this.set({ host: { ...this.state.host, ...patch } })
  }

  private patchViewer(patch: Partial<ViewerState>) {
    this.set({ viewer: { ...this.state.viewer, ...patch } })
  }

  private log(line: string) {
    const next = [...this.state.logs, line].slice(-120)
    this.set({ logs: next })
  }

  private send(to: string, message: SignalMessage) {
    const payload = encodeSignal(message)
    void this.link.send(to, payload).catch((error: unknown) => {
      const failure = classifyShareFailure(error, 'link')
      this.log(`信令发送失败：${failure.message}`)
    })
  }

  async init() {
    if (this.started) return
    this.started = true
    await this.link.start({
      signal: (from, payload) => void this.onSignal(from, payload),
      link: (status) => this.onLink(status),
      peers: () => this.onPeers(),
      log: (line) => this.log(line),
    })
    this.set({ provider: shareConfig.get().provider, link: this.link.current })
    if (!isTauri) return
    try {
      const logs = await protocol.shareLogs().catch(() => [])
      if (logs.length) this.set({ logs: logs.slice(-120) })
    } catch {
      /* 事件通道不可用时仍可手动刷新 */
    }
    // 采集来源结束（共享的窗口被关掉）：Rust 侧已经收尾，这里把会话状态同步成「已结束」。
    try {
      const unlisten = await listenEvent('ts://share-capture-ended', () => {
        void this.host.handleCaptureEnded()
      })
      this.disposers.push(unlisten)
    } catch {
      /* 没有事件通道时窗口关闭只会表现为画面停住 */
    }
  }

  destroy() {
    for (const dispose of this.disposers) dispose()
    this.disposers = []
    this.link.stop()
    this.started = false
  }

  /**
   * 空闲时释放控制面：关掉房间、停掉状态轮询与事件监听。
   *
   * 共享页是按需初始化的（`init()`），离开页面且没有任何会话时必须把资源还回去，
   * 否则 1.5s 一次的状态轮询和 7980 端口会在整个应用生命周期里一直占着。
   * 有共享或有观看时**不释放**——共享中切到语音页要继续在后台跑。
   * 房间会一起关掉：下次点「开始共享」时 `startShare()` 本来就会重新开房。
   */
  async releaseIfIdle(): Promise<boolean> {
    if (!this.started) return false
    const { host, viewer } = this.state
    const busy =
      Boolean(host.session) ||
      host.phase === 'starting' ||
      host.phase === 'live' ||
      Boolean(viewer.sid) ||
      viewer.stage === 'joining'
    if (busy) return false
    try {
      await this.leaveRoom()
    } catch {
      /* 关闭房间失败也要继续释放本地监听 */
    }
    this.destroy()
    this.set({ link: { ...EMPTY_LINK }, peers: [], remote: [] })
    return true
  }

  // ---------- 房间 ----------

  /** 房主开房间（已经在本房间里就复用）。 */
  async openRoom(pin: string, room = this.roomCode || randomRoom()): Promise<ShareFailure | null> {
    const target = roomFor(room)
    // 房主开好端口后 phase 是 `listening`，不是 `ready`：两个都算「已经开好了」。
    // 漏判 listening 会让每次「开始共享」都重新 bind 端口，第二次必然 EADDRINUSE。
    const opened = this.link.current.phase === 'ready' || this.link.current.phase === 'listening'
    if (opened && this.state.link.room === target) return null
    try {
      const status = await this.link.host(target, this.nickname, pin)
      this.room = status.room || target
      return null
    } catch (error) {
      return classifyShareFailure(error, 'link')
    }
  }

  /** 观众加入房间（地址与房间号来自邀请码）。 */
  async joinRoom(options: {
    url: string
    room: string
    pin?: string
    name?: string
  }): Promise<ShareFailure | null> {
    if (this.link.current.phase === 'ready' && this.state.link.room === roomFor(options.room)) {
      return null
    }
    const name = (options.name || this.nickname || '观众').slice(0, 24)
    try {
      const status = await this.link.join(options.room, options.url, name, options.pin ?? '')
      this.room = status.room || options.room
      return null
    } catch (error) {
      return classifyShareFailure(error, 'link')
    }
  }

  async leaveRoom() {
    await this.stopShare(true)
    await this.stopWatching()
    await this.link.leave()
    this.room = ''
    this.set({ remote: [], peers: [], link: { ...EMPTY_LINK } })
  }

  setProvider(provider: ShareProvider): boolean {
    if (provider === this.state.provider) return true
    // 共享/观看中切换提供方会静默掐断正在进行的会话：这里直接拒绝，由界面提示先停掉。
    if (this.state.host.session || this.state.viewer.sid) return false
    shareConfig.update({ provider })
    void this.leaveRoom()
    this.set({ provider })
    return true
  }

  applyConfig() {
    this.set({ provider: shareConfig.get().provider })
  }

  async refreshLink() {
    if (!isTauri) return
    await this.link.refresh()
    const logs = await protocol.shareLogs().catch(() => [])
    if (logs.length) this.set({ logs: logs.slice(-120) })
  }

  // ---------- 来源 ----------

  /**
   * 采集来源：显示器（DXGI 输出）与窗口（WGC），都由 Rust 侧枚举。
   * 窗口列表只在需要时现取——它要遍历全部顶层窗口，比枚举输出贵。
   */
  async refreshSources(): Promise<ShareCaptureSource[]> {
    await this.init()
    if (!isTauri) {
      this.set({ sources: [], windows: [] })
      return []
    }
    const outputs = await protocol.shareMediaOutputs().catch(() => [])
    const sources: ShareCaptureSource[] = outputs
      .filter((item) => item.attachedToDesktop)
      .map((item, order) => ({
        id: `output:${item.index}`,
        name: item.name || `显示器 ${order + 1}`,
        kind: 'monitor' as const,
        width: item.width,
        height: item.height,
        primary: order === 0,
      }))
    this.set({ sources })
    return sources
  }

  /** 枚举可共享的窗口（只在用户切到「窗口」时调用）。 */
  async refreshWindows(): Promise<ShareCaptureSource[]> {
    if (!isTauri) return []
    const windows = await protocol.shareMediaWindows().catch(() => [])
    const list: ShareCaptureSource[] = windows.map((item) => ({
      id: `window:${item.hwnd}`,
      name: item.processName ? `${item.title}（${item.processName}）` : item.title,
      kind: 'window' as const,
      width: item.width,
      height: item.height,
      primary: false,
    }))
    this.set({ windows: list })
    return list
  }

  // ---------- 共享者 ----------

  async startShare(
    quality: ShareQuality,
    options: StartShareOptions & { pin?: string } & ShareSourceSelection = {},
  ): Promise<ShareFailure | null> {
    if (this.state.host.phase === 'live' || this.state.host.phase === 'starting') return null
    const pin = (options.pin ?? '').trim()
    // 先开房间：announce 与 offer 都要有可投递的控制面。
    const failure = await this.openRoom(pin)
    if (failure) return failure
    const next = normalizeQuality(quality)
    shareConfig.setQuality(next)
    this.set({ host: { ...emptyHost() } })
    return this.host.start(next, options)
  }

  /** 共享中换来源：显示器（`output`）或窗口（`window`）。 */
  async switchSource(selection: ShareSourceSelection = {}) {
    return this.host.switchSource(selection)
  }

  /** Rust 侧通知「采集来源已经结束」（窗口被关掉了）：共享自动收尾。 */
  async handleCaptureEnded() {
    await this.host.handleCaptureEnded()
  }

  pauseShare() {
    this.host.pause()
  }

  resumeShare() {
    this.host.resume()
  }

  async stopShare(silent = false) {
    await this.host.stop('user')
    if (silent) this.patchHost({ session: null })
  }

  async updateQuality(quality: ShareQuality) {
    await this.host.updateQuality(quality)
  }

  setQuality(quality: ShareQuality) {
    shareConfig.setQuality(quality)
    this.patchHost({ session: this.state.host.session })
  }

  async setDegradation(mode: 'balanced' | 'resolution' | 'framerate') {
    shareConfig.update({ degradation: mode })
    await this.host.setDegradation(mode)
  }

  announceNow() {
    this.host.announce()
  }

  // ---------- 观看者 ----------

  async watch(session: ShareSessionInfo, pin = ''): Promise<ShareFailure | null> {
    return this.viewer.watch(session, pin)
  }

  async stopWatching() {
    await this.viewer.stop('user')
    // 主动退出直接回到 idle：`stop()` 留下的 `ended` 是给「对方结束了」用的覆盖层，
    // 用户自己点「停止观看」再看到「共享已结束」只会以为没点中。
    await this.viewer.reset()
  }

  /** 观看失败/结束后回到干净状态（界面的「返回」）。 */
  async resetViewer() {
    await this.viewer.reset()
  }

  toggleViewerAudio(): boolean {
    return this.viewer.toggleAudio()
  }

  toggleViewerPause(): boolean {
    return this.viewer.toggleLocalPause()
  }

  confirmViewerPlayback() {
    this.viewer.confirmPlayed()
  }

  markViewerNeedsPlay() {
    this.viewer.markNeedsPlay()
  }

  dismissHostFailure() {
    this.patchHost({ failure: null })
  }

  dismissViewerFailure() {
    this.patchViewer({ failure: null })
  }

  // ---------- 房间列表 ----------

  requestShares(force = false) {
    if (this.state.host.session) return
    if (!this.link.ready) return
    const now = Date.now()
    if (!force && now - this.lastProbeAt < 4000) return
    this.lastProbeAt = now
    this.send('*', { t: 'probe', s: '' })
  }

  // ---------- 事件 ----------

  private onLink(incoming: IncomingLink) {
    const status = { ...incoming } as ShareState['link']
    const previous = this.state.link
    this.set({ link: status })
    this.onPeers()
    if (status.phase === 'ready' && previous.phase !== 'ready') {
      // 刚进房间：立刻问一次，不用等共享者的重播定时器。
      window.setTimeout(() => this.requestShares(true), 300)
      window.setTimeout(() => void this.refreshSources().catch(() => {}), 500)
    }
    if (status.phase === 'off' || status.phase === 'error') {
      this.set({ peers: [], remote: [] })
      if (this.state.host.session || this.state.host.phase === 'live') {
        void this.host.stop('link')
      }
      if (this.state.viewer.sid) void this.viewer.stop('link')
    }
    this.scheduleAnnounce()
  }

  private onPeers() {
    const peers = this.link.peers()
    this.set({ peers })
    const alive = new Set(peers.map((peer) => peer.id))
    for (const viewer of this.state.host.viewers) {
      if (!alive.has(viewer.id)) this.host.closeViewer(viewer.id)
    }
    const remote = this.state.remote.filter((item) => alive.has(item.hostId))
    if (remote.length !== this.state.remote.length) this.set({ remote })
    const watching = this.state.viewer.hostId
    if (watching && !alive.has(watching)) void this.viewer.stop('remote')
  }

  private scheduleAnnounce() {
    if (this.announceTimer != null) window.clearTimeout(this.announceTimer)
    if (!this.state.host.session) return
    this.announceTimer = window.setTimeout(() => {
      this.announceTimer = null
      this.host.announce()
    }, 300)
  }

  private async onSignal(from: string, payload: string) {
    const message = decodeSignal(payload)
    if (!message) return
    try {
      await this.dispatch(from, message)
    } catch (error) {
      this.log(`处理信令失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async dispatch(from: string, message: SignalMessage) {
    switch (message.t) {
      case 'announce': {
        const session = message.s
        if (session.hostId === this.link.selfId) return
        const next = this.state.remote.filter((item) => item.sid !== session.sid)
        this.set({ remote: [...next, session] })
        break
      }
      case 'off': {
        this.set({ remote: this.state.remote.filter((item) => item.sid !== message.s) })
        if (this.state.viewer.sid === message.s) this.viewer.onRemoteEnd(message.s)
        break
      }
      case 'pause': {
        this.set({
          remote: this.state.remote.map((item) =>
            item.sid === message.s ? { ...item, paused: true } : item,
          ),
        })
        this.viewer.onPaused(message.s)
        break
      }
      case 'resume': {
        this.set({
          remote: this.state.remote.map((item) =>
            item.sid === message.s ? { ...item, paused: false } : item,
          ),
        })
        this.viewer.onResumed(message.s)
        break
      }
      case 'probe':
        if (this.state.host.session) this.announceNow()
        break
      case 'hello':
        await this.host.handleHello(from, message.name, message.pin)
        break
      case 'welcome':
        this.viewer.acceptWelcome(message)
        break
      case 'deny':
        this.viewer.acceptDenial(message)
        break
      case 'offer':
        this.viewer.acceptOffer(message)
        break
      case 'answer':
        await this.host.handleAnswer(from, message.s, message.sdp)
        break
      case 'ice':
        if (message.r === 'viewer') await this.host.addRemoteCandidate(from, message.c)
        else await this.viewer.addRemoteCandidate(message.c)
        break
      case 'bye':
        this.host.closeViewer(from)
        break
      default:
        break
    }
  }
}

export const share = new ShareClient()
export type { SignalMessage }
