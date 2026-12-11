// 共享者（Host）状态机。
//
// 对照 Piik 的 HostPage / presentation lifecycle：
// - phase: idle → starting → live → ending / error；暂停是 live 上的开关，不改变 phase；
// - 每次开始/停止都会递增 generation，所有 await 之后都要重新确认自己仍是当前会话，
//   否则「启动中点了停止」会留下第二套采集或第二条轨道；
// - 观众准入在本机判定（容量、PIN、是否仍在共享），拒绝也要给对方一个稳定代码。
//
// ## 媒体面在 Rust
//
// 采集、编码、发送全部由 `share_media_*` 命令驱动（DXGI → NVENC → webrtc-rs），
// 前端只负责**控制面**：会话归属、准入、announce 重播、把 offer/answer/ICE 在
// 信令与 Rust 之间转发。这样断线重连时不会出现两份状态对不上。
//
// 前端不再持有任何 RTCPeerConnection —— 观众端的连接由 Rust 侧管理。

import { iceServers, shareConfig } from './config'
import { classifyShareFailure } from './failure'
import { normalizeQuality, screenBitrate } from './quality'
import type { SignalMessage } from './signals'
import type {
  HostState,
  HostViewer,
  ShareCaptureStats,
  ShareEncodeStats,
  ShareFailure,
  ShareQuality,
  ShareSessionInfo,
  StartShareOptions,
  SwitchSourceOptions,
} from './types'
import type { ShareMediaInfoDto, ShareMediaStatsDto } from '../protocol'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export interface HostDeps {
  patch: (patch: Partial<HostState>) => void
  send: (to: string, message: SignalMessage) => void
  /** 本机在控制面里的对端 id */
  selfId: () => string
  selfName: () => string
  /** 控制面是否就绪 */
  ready: () => boolean
  peerName: (id: string) => string
  applyQuality: (quality: ShareQuality) => void
  log: (line: string) => void
}

/** 上行总预算：实测本机 WiFi 上行约 28 Mbps，留一截余量。 */
const DEFAULT_UPLINK_CAP = 24_000_000

/** 共享者选的采集来源：显示器（DXGI 输出序号）或某个窗口（HWND 字符串）。 */
export interface ShareSourceSelection {
  output?: number
  window?: string
}

export class HostShare {
  private generation = 0
  private phase: HostState['phase'] = 'idle'
  private paused = false
  private session: ShareSessionInfo | null = null
  private pin = ''
  private media: ShareMediaInfoDto | null = null
  /** 当前采集的显示器序号（DXGI 输出）。 */
  private output: number | undefined
  /** 当前采集的窗口 HWND（十进制字符串）。 */
  private window: string | undefined
  private viewers = new Map<string, HostViewer>()
  private admitted = new Set<string>()
  private announceTimer: number | null = null
  private statsTimer: number | null = null

  constructor(private deps: HostDeps) {}

  get current(): ShareSessionInfo | null {
    return this.session
  }

  get phaseName(): HostState['phase'] {
    return this.phase
  }

  get isPaused(): boolean {
    return this.paused
  }

  private setPhase(phase: HostState['phase']) {
    this.phase = phase
    this.deps.patch({ phase })
  }

  private broadcast(message: SignalMessage) {
    this.deps.send('*', message)
  }

  private fail(error: unknown, action: Parameters<typeof classifyShareFailure>[1]): ShareFailure {
    const failure = classifyShareFailure(error, action)
    if (failure.cancelled) {
      this.setPhase('idle')
      this.deps.patch({ failure: null, session: null, source: null, stream: null, viewers: [] })
    } else {
      this.setPhase('error')
      this.deps.patch({ failure, session: null, source: null, stream: null, viewers: [] })
    }
    this.session = null
    return failure
  }

  /** 开始共享。返回 null 表示成功；失败时状态已更新（cancelled 或 error）。 */
  async start(
    quality: ShareQuality,
    options: StartShareOptions & { pin?: string } & ShareSourceSelection = {},
  ): Promise<ShareFailure | null> {
    if (this.phase === 'starting' || this.phase === 'live') return null
    if (!this.deps.ready()) {
      return this.fail(new Error('server/not-connected|控制面尚未就绪'), 'link')
    }
    const config = shareConfig.get()
    const generation = ++this.generation
    this.pin = (options.pin ?? '').trim().slice(0, 32)
    this.paused = false
    this.setPhase('starting')
    this.deps.patch({
      paused: false,
      failure: null,
      source: null,
      session: null,
      stream: null,
      stats: null,
      encode: null,
      viewers: [],
      audioError: null,
    })

    const normalized = normalizeQuality(quality)
    const { protocol } = await import('../protocol')

    // 先摸清来源：既为了给采集指定目标，也为了按真实像素数算码率。
    const window = options.window
    let output = window ? undefined : options.output
    let sourceName = '整个屏幕'
    let sourceKind: 'monitor' | 'window' = window ? 'window' : 'monitor'
    let sourceWidth = 0
    let sourceHeight = 0
    try {
      if (window) {
        const windows = await protocol.shareMediaWindows()
        const picked = windows.find((item) => item.hwnd === window)
        if (picked) {
          sourceWidth = picked.width
          sourceHeight = picked.height
          sourceName = picked.processName
            ? `${picked.title}（${picked.processName}）`
            : picked.title
        }
      } else {
        const outputs = await protocol.shareMediaOutputs()
        const usable = outputs.filter((item) => item.attachedToDesktop)
        if (output == null && usable.length) output = usable[0].index
        const picked = outputs.find((item) => item.index === output)
        if (picked) {
          sourceWidth = picked.width
          sourceHeight = picked.height
          sourceName = picked.name ? `${picked.name}（${picked.width}×${picked.height}）` : '整个屏幕'
        }
      }
    } catch {
      // 枚举失败不致命：交给 Rust 侧用默认输出。
    }

    let info: ShareMediaInfoDto
    try {
      info = await protocol.shareMediaStart({
        fps: normalized.frameRate,
        bitrate: screenBitrate(normalized, normalized.frameRate, sourceWidth, sourceHeight),
        resolution: normalized.resolution,
        audio: normalized.systemAudio,
        output,
        window,
        uplinkCap: DEFAULT_UPLINK_CAP,
        iceServers: iceServers(config).map((server) => ({
          urls: Array.isArray(server.urls) ? server.urls : [server.urls],
          username: server.username ?? '',
          credential: server.credential ?? '',
        })),
      })
    } catch (error) {
      if (generation !== this.generation) return null
      return this.fail(error, 'capture')
    }
    if (generation !== this.generation) {
      await protocol.shareMediaStop().catch(() => {})
      return null
    }

    this.media = info
    this.output = output
    this.window = window
    const source = {
      id: window ? `window:${window}` : `output:${info.width}x${info.height}`,
      name: sourceName,
      kind: sourceKind,
      width: info.width,
      height: info.height,
      primary: true,
    }

    const session: ShareSessionInfo = {
      sid: `s-${this.deps.selfId()}-${Date.now().toString(36)}`,
      hostId: this.deps.selfId(),
      hostName: this.deps.selfName() || '共享者',
      name: source.name,
      sourceName: source.name,
      sourceKind: source.kind,
      quality: normalized,
      hasAudio: info.hasAudio,
      paused: false,
      startedAt: Date.now(),
      viewers: 0,
    }
    this.session = session
    this.setPhase('live')
    this.deps.patch({ session, source, stream: null, audioError: null, stats: null, encode: null })
    this.broadcast({ t: 'announce', v: 2, s: session })
    this.deps.log(
      `开始共享：采集 ${info.width}×${info.height} → 编码 ${info.encodeWidth}×${info.encodeHeight} · ${info.pathDesc} · ${info.profile}@${info.level} · NVENC API ${info.driverVersion}${info.hasAudio ? ' · 含系统声音' : ''}`,
    )
    this.startAnnouncer()
    this.startStats()
    return null
  }

  /** 重播会话（有人刚进房间 / 请求探测时）。 */
  announce() {
    if (this.session) this.broadcast({ t: 'announce', v: 2, s: this.session })
  }

  /**
   * 共享中切换来源（显示器或窗口）。
   *
   * 两条路都是热切换：Rust 侧重建采集与编码器，观众按带内 SPS 自动跟上。
   * 声音目标跟着来源一起换——窗口只抓它所属进程，全屏抓除 RaySpeak 外的全部桌面声音。
   *
   * 「窗口 → 屏幕」必须给 Rust 一个**具体的**输出序号：它只有看到 `output` 才会把
   * 窗口清掉，缺省会被当成「什么都没改」。所以这里在缺省时补第一块已连接桌面的屏。
   */
  async switchSource(
    options: SwitchSourceOptions & ShareSourceSelection = {},
  ): Promise<ShareFailure | null> {
    if (this.phase !== 'live' || !this.session) return null
    const window = options.window
    let output = window ? undefined : options.output
    if (window == null && this.window == null && (output == null || output === this.output)) {
      return null
    }
    if (window != null && window === this.window) return null
    const { protocol } = await import('../protocol')
    try {
      const outputs = window
        ? []
        : await protocol.shareMediaOutputs().catch(() => [])
      if (window == null && output == null) {
        output = outputs.find((item) => item.attachedToDesktop)?.index
        if (output == null) throw new Error('没有可采集的显示器')
      }
      const info = await protocol.shareMediaReconfigure(window ? { window } : { output })
      this.media = info
      this.output = output
      this.window = window
      let sourceName = '整个屏幕'
      let sourceKind: 'monitor' | 'window' = 'monitor'
      if (window) {
        sourceKind = 'window'
        const picked = (await protocol.shareMediaWindows().catch(() => [])).find(
          (item) => item.hwnd === window,
        )
        sourceName = picked
          ? picked.processName
            ? `${picked.title}（${picked.processName}）`
            : picked.title
          : '窗口'
      } else {
        const picked = outputs.find((item) => item.index === output)
        sourceName = picked?.name ? `${picked.name}（${picked.width}×${picked.height}）` : '整个屏幕'
      }
      const source = {
        id: window ? `window:${window}` : `output:${info.width}x${info.height}`,
        name: sourceName,
        kind: sourceKind,
        width: info.width,
        height: info.height,
        primary: true,
      }
      const session = { ...this.session, sourceName, name: sourceName, sourceKind }
      this.session = session
      this.deps.patch({ session, source })
      this.broadcast({ t: 'announce', v: 2, s: session })
      this.deps.log(`已切换到 ${sourceName}`)
      return null
    } catch (error) {
      const failure = classifyShareFailure(error, 'source')
      this.deps.patch({ failure: null })
      this.deps.log(`切换来源失败：${error instanceof Error ? error.message : String(error)}`)
      return failure
    }
  }

  pause() {
    if (this.phase !== 'live' || !this.session || this.paused) return
    this.paused = true
    // 采集线程停抓帧：编码器不发任何包，观众看到的是最后一帧。
    void import('../protocol').then(({ protocol }) => protocol.shareMediaPause(true).catch(() => {}))
    const session = { ...this.session, paused: true }
    this.session = session
    this.deps.patch({ paused: true, session })
    this.broadcast({ t: 'pause', s: session.sid })
  }

  resume() {
    if (this.phase !== 'live' || !this.session || !this.paused) return
    this.paused = false
    void import('../protocol').then(({ protocol }) => {
      void protocol.shareMediaPause(false).catch(() => {})
      // 恢复后立刻补一个关键帧，观众不用等满一个 GOP。
      void protocol.shareMediaRequestKeyframe().catch(() => {})
    })
    const session = { ...this.session, paused: false }
    this.session = session
    this.deps.patch({ paused: false, session })
    this.broadcast({ t: 'resume', s: session.sid })
  }

  /**
   * 共享中调整画质。
   *
   * 码率走 NVENC 运行时重配；分辨率靠 NVENC 内部缩放；帧率只是采集线程的节流间隔。
   * 三样都不需要动 WebRTC 连接：改分辨率时 Rust 侧重建编码器，新码流第一个 IDR
   * 自带新的 SPS/PPS，浏览器按带内参数集直接切分辨率，观众端无感。
   *
   * 唯一不能热切换的是**系统声音**：音频轨在建连接时就定了，中途加轨要重新协商，
   * 所以开关变化只提示需要重新开始共享。
   */
  async updateQuality(quality: ShareQuality) {
    const next = normalizeQuality(quality)
    this.deps.applyQuality(next)
    const session = this.session
    const media = this.media
    if (!session || !media) return

    const { protocol } = await import('../protocol')
    const bitrate = screenBitrate(next, next.frameRate, media.width, media.height)
    let info = media
    try {
      info = await protocol.shareMediaReconfigure({
        fps: next.frameRate,
        bitrate,
        resolution: next.resolution,
      })
      this.media = info
    } catch (error) {
      this.deps.log(`调整画质失败：${error instanceof Error ? error.message : String(error)}`)
      return
    }

    const updated = { ...session, quality: next, hasAudio: info.hasAudio }
    this.session = updated
    this.deps.patch({ session: updated })
    if (next.systemAudio !== info.hasAudio) {
      this.deps.log('系统声音的开关需要重新开始共享才生效（音频轨在建立连接时就定了）')
    }
    this.deps.log(
      `画质已切换：编码 ${info.encodeWidth}×${info.encodeHeight} @ ${info.fps}fps · ${info.profile}@${info.level}`,
    )
    this.broadcast({ t: 'announce', v: 2, s: updated })
  }

  /** 清晰/流畅/均衡：Rust 侧是硬编恒定码率，不再有浏览器那套降级策略。 */
  async setDegradation(_mode: 'balanced' | 'resolution' | 'framerate') {
    this.deps.log('硬件编码走恒定码率，没有浏览器端的降级策略')
  }

  /** 结束共享。reason 只影响提示语气：用户停止 / 来源结束 / 控制面断开。 */
  async stop(reason: 'user' | 'capture-ended' | 'link' = 'user') {
    const session = this.session
    const wasActive = this.phase === 'starting' || this.phase === 'live'
    if (!wasActive && !session) return
    this.generation += 1
    this.setPhase('ending')
    if (session) this.broadcast({ t: 'off', s: session.sid })
    this.session = null
    await this.release()
    const text =
      reason === 'capture-ended'
        ? '被共享的画面已经结束，共享已停止'
        : reason === 'link'
          ? '控制面已断开，共享已停止'
          : '共享已结束'
    this.setPhase('ended')
    this.deps.patch({
      paused: false,
      session: null,
      stream: null,
      stats: null,
      encode: null,
      viewers: [],
      source: null,
      audioError: null,
    })
    if (text) this.deps.log(text)
  }

  /** 回到 idle（未开始的取消 / 控制面断开后重置）。 */
  async reset() {
    this.generation += 1
    this.session = null
    await this.release()
    this.setPhase('idle')
    this.deps.patch({
      paused: false,
      session: null,
      stream: null,
      stats: null,
      encode: null,
      viewers: [],
      source: null,
      audioError: null,
      failure: null,
    })
  }

  /** 采集端发来的「画面结束」（Rust 侧会话失效）。 */
  async handleCaptureEnded() {
    if (this.phase !== 'live') return
    await this.stop('capture-ended')
  }

  // ---------- 观众准入 ----------

  /** 观众请求加入：容量、PIN、是否仍在共享，都在这里判定，然后**由共享者发 offer**。 */
  async handleHello(from: string, name: string, pin: string) {
    const session = this.session
    if (this.phase !== 'live' || !session) {
      this.deps.send(from, { t: 'deny', s: '', code: 'session/gone', message: '共享已经结束' })
      return
    }
    if (this.pin && pin.trim() !== this.pin) {
      this.deps.send(from, {
        t: 'deny',
        s: session.sid,
        code: 'session/pin',
        message: '房间 PIN 不正确',
      })
      return
    }
    const limit = Math.min(20, Math.max(1, shareConfig.get().maxViewers))
    if (!this.admitted.has(from) && this.viewers.size >= limit) {
      this.deps.send(from, {
        t: 'deny',
        s: session.sid,
        code: 'session/full',
        message: `已达到 ${limit} 位观众上限`,
      })
      return
    }
    this.admitted.add(from)
    this.viewers.set(from, {
      id: from,
      name: name || this.deps.peerName(from) || from,
      since: Date.now(),
      state: 'connecting',
      bitrateKbps: 0,
      rttMs: null,
      limitation: 'none',
      path: 'unknown',
    })
    this.deps.patch({ viewers: [...this.viewers.values()] })
    this.deps.send(from, {
      t: 'welcome',
      s: session.sid,
      host: session.hostId,
      name: session.hostName,
      audio: session.hasAudio,
    })
    await this.sendOffer(from)
  }

  /** 给某个观众建连接并发出 offer（观众发来 hello 后调用，或重连时调用）。 */
  async sendOffer(from: string) {
    const session = this.session
    if (!session || !this.media) return
    const { protocol } = await import('../protocol')
    let sdp: string
    try {
      sdp = await protocol.shareMediaOffer(from)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Rust 侧判定「该观众已在观看」时直接复用现有连接，不算失败。
      if (message.includes('already-watching')) return
      this.deps.log(`向 ${from} 发 offer 失败：${message}`)
      this.closeViewer(from)
      return
    }
    this.admitted.add(from)
    this.deps.send(from, { t: 'offer', s: session.sid, sdp })
    this.deps.log(`已向 ${from} 发出 offer（${sdp.length} B）`)
    const viewer = this.viewers.get(from)
    if (viewer) {
      this.viewers.set(from, { ...viewer, state: 'watching' })
      this.deps.patch({ viewers: [...this.viewers.values()] })
    }
    this.updateViewerCount()
  }

  /** 观众回 answer：落地远端描述，媒体通道就通了。 */
  async handleAnswer(from: string, sid: string, sdp: string) {
    if (this.session?.sid !== sid) return
    const { protocol } = await import('../protocol')
    try {
      await protocol.shareMediaAnswer(from, sdp)
      this.deps.log(`${from} 已回 answer，等待画面`)
    } catch (error) {
      this.deps.log(`应用 answer 失败：${error instanceof Error ? error.message : String(error)}`)
      this.closeViewer(from)
    }
  }

  closeViewer(viewer: string) {
    void import('../protocol').then(({ protocol }) => protocol.shareMediaClose(viewer).catch(() => {}))
    this.admitted.delete(viewer)
    if (this.viewers.delete(viewer)) {
      this.deps.patch({ viewers: [...this.viewers.values()] })
      this.updateViewerCount()
    }
  }

  /** 观众端的 ICE 候选直接转给 Rust 侧的连接。 */
  async addRemoteCandidate(from: string, candidate: RTCIceCandidateInit) {
    const { protocol } = await import('../protocol')
    await protocol.shareMediaIce(from, candidate).catch(() => {})
  }

  // ---------- 内部 ----------

  private updateViewerCount() {
    const session = this.session
    if (!session) return
    const next = { ...session, viewers: this.viewers.size }
    this.session = next
    this.deps.patch({ session: next })
  }

  private startAnnouncer() {
    this.stopAnnouncer()
    // 观众可能比 announce 晚进房间：必须周期重播，否则它永远收不到会话信息、
    // 握手会一直卡在 joined（实测观众晚到 33 秒就直接卡死）。
    this.announceTimer = window.setInterval(() => {
      if (this.phase === 'live' && this.session) this.announce()
    }, 5_000)
  }

  private stopAnnouncer() {
    if (this.announceTimer != null) {
      window.clearInterval(this.announceTimer)
      this.announceTimer = null
    }
  }

  /** 从 Rust 侧拉真实统计：采集帧率、编码耗时、每个观众的码率。 */
  private startStats() {
    this.stopStats()
    let lastFrames = 0
    let lastAt = performance.now()
    const tick = () => {
      const media = this.media
      if (!media) return
      void import('../protocol')
        .then(({ protocol }) => protocol.shareMediaStats())
        .then((stats: ShareMediaStatsDto) => {
          if (!stats.running) return
          // Rust 侧重建链路后（切档位 / 改分辨率 / 换显示器）以它的 info 为准。
          if (stats.info) this.media = stats.info
          const media = this.media
          if (!media) return
          const now = performance.now()
          const dt = Math.max(0.001, (now - lastAt) / 1000)
          const fps = (stats.capture.frames - lastFrames) / dt
          lastFrames = stats.capture.frames
          lastAt = now

          const capture: ShareCaptureStats = {
            width: media.width,
            height: media.height,
            fps: Math.round(fps),
            surface: media.sourceKind === 'window' ? 'window' : 'monitor',
            ended: false,
          }
          const encode: ShareEncodeStats = {
            fps: Math.round(fps),
            width: media.encodeWidth,
            height: media.encodeHeight,
            bitrateKbps: Math.round(stats.capture.bitrateMbps * 1000),
            availableKbps: 0,
            limitation: 'none',
            encoder: `NVENC ${media.profile}@${media.level}`,
            codec: 'h264',
            targetKbps: Math.round(stats.effectiveBitrate / 1000),
            encodeMs: stats.capture.encodeMs,
            // 硬编恒定码率，不会因为带宽不足被浏览器偷偷降分辨率。
            resolutionChanges: 0,
            rebuilds: stats.capture.rebuilds,
          }
          this.deps.patch({ stats: capture, encode })

          // 观众状态以 Rust 侧为准（掉线的会被摘掉）。
          const alive = new Set(stats.viewers.map((item) => item.id))
          for (const id of [...this.viewers.keys()]) {
            if (!alive.has(id)) this.closeViewer(id)
          }
          for (const item of stats.viewers) {
            const viewer = this.viewers.get(item.id)
            if (!viewer) continue
            this.viewers.set(item.id, {
              ...viewer,
              state: item.state === 'watching' ? 'watching' : 'connecting',
              bitrateKbps: Math.round(item.bitrateMbps * 1000),
            })
          }
          this.deps.patch({ viewers: [...this.viewers.values()] })
        })
        .catch(() => {})
    }
    tick()
    this.statsTimer = window.setInterval(tick, 1000)
  }

  private stopStats() {
    if (this.statsTimer != null) {
      window.clearInterval(this.statsTimer)
      this.statsTimer = null
    }
  }

  private async release() {
    this.stopAnnouncer()
    this.stopStats()
    const { protocol } = await import('../protocol')
    await protocol.shareMediaStop().catch(() => {})
    this.media = null
    this.output = undefined
    this.window = undefined
    this.viewers.clear()
    this.admitted.clear()
    this.paused = false
    // 给 Rust 一点时间收尾，避免紧接着的下一次 start 抢资源。
    await sleep(50)
  }
}
