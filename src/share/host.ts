// 共享者（Host）状态机。
//
// 对照 Piik 的 HostPage / presentation lifecycle：
// - phase: idle → starting → live → ending / error；暂停是 live 上的开关，不改变 phase；
// - 每次开始/停止都会递增 generation，所有 await 之后都要重新确认自己仍是当前会话，
//   否则「启动中点了停止」会留下第二套采集或第二条轨道；
// - 采集失败分两类：用户取消（Permission/Abort）回到 idle 并给一条提示，
//   真实失败才进入 error 并附带排障清单；
// - 共享中切换来源不打断观众：新轨道直接 replaceTrack，协商与编码器都不动；
// - 暂停只关掉轨道的 enabled，观众看到暂停覆盖层；
// - 观众准入在本机判定（容量、PIN、是否仍在共享），拒绝也要给对方一个稳定代码。
//
// 采集走 WebView2 原生 `getDisplayMedia`（见 `capture.ts`）：拿到的是真正的
// MediaStreamTrack，直接 addTransceiver 就能发，不需要帧泵、不需要 JPEG 与 IPC。

import { iceServers, shareConfig } from './config'
import { onCaptureEnded, readTrackSettings, startNativeCapture, type NativeCapture } from './capture'
import {
  applySendParams,
  createPeer,
  preferCodecs,
  sampleOutbound,
  type AppliedSendParams,
  type Degradation,
} from './encode'
import { classifyShareFailure } from './failure'
import { normalizeQuality, resolveSendFps } from './quality'
import type { SignalMessage } from './signals'
import type {
  HostState,
  HostViewer,
  ShareCaptureStats,
  ShareFailure,
  ShareQuality,
  ShareSessionInfo,
  StartShareOptions,
  SwitchSourceOptions,
  TransportPath,
} from './types'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

interface GeneratedAudioTrack extends MediaStreamTrack {
  writable: WritableStream<AudioFrameLike>
}

interface AudioFrameLike {
  close(): void
}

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

export class HostShare {
  private generation = 0
  private capture: NativeCapture | null = null
  private detachEnded: (() => void) | null = null
  private audioWriter: WritableStreamDefaultWriter<AudioFrameLike> | null = null
  private audioTrack: MediaStreamTrack | null = null
  private audioGeneration = 0
  private degradation: Degradation = 'balanced'
  private phase: HostState['phase'] = 'idle'
  private paused = false
  private session: ShareSessionInfo | null = null
  private pin = ''
  private viewers = new Map<string, HostViewer>()
  private peers = new Map<string, RTCPeerConnection>()
  private admitted = new Set<string>()
  private pendingIce = new Map<string, RTCIceCandidateInit[]>()
  private statsTimers = new Map<string, number>()
  private encodeSampler = new Map<string, { bytes: number; at: number }>()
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
      this.deps.patch({
        failure: null,
        session: null,
        source: null,
        stream: null,
        viewers: [],
      })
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
    options: StartShareOptions & { pin?: string } = {},
  ): Promise<ShareFailure | null> {
    if (this.phase === 'starting' || this.phase === 'live') return null
    if (!this.deps.ready()) {
      return this.fail(new Error('server/not-connected|控制面尚未就绪'), 'link')
    }
    const config = shareConfig.get()
    const generation = ++this.generation
    this.degradation = options.degradation ?? config.degradation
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

    // 采集是点击手势里的第一个 await：权限/选择器必须在其它异步工作之前弹出，
    // 否则浏览器会判定没有用户手势而直接拒绝。
    let capture: NativeCapture
    try {
      capture = await startNativeCapture(quality, { systemAudio: false })
    } catch (error) {
      if (generation !== this.generation) return null
      return this.fail(error, 'capture')
    }
    if (generation !== this.generation) {
      capture.dispose()
      return null
    }

    this.capture = capture
    // 用户从浏览器浮条点「停止共享」时轨道直接 ended：必须收尾整个会话，
    // 否则共享者界面一直停在「正在共享」而观众看到黑屏。
    this.detachEnded = onCaptureEnded(capture.track, () => {
      if (generation !== this.generation) return
      void this.stop('capture-ended')
    })

    // 系统声音是加分项：失败不影响画面，只记录原因。
    let audioError: string | null = null
    if (quality.systemAudio) {
      try {
        await this.startAudio()
      } catch (error) {
        audioError = classifyShareFailure(error, 'sourceAudio').message
      }
    }
    if (generation !== this.generation) {
      this.releaseCapture()
      return null
    }

    const session: ShareSessionInfo = {
      sid: `s-${this.deps.selfId()}-${Date.now().toString(36)}`,
      hostId: this.deps.selfId(),
      hostName: this.deps.selfName() || '共享者',
      name: capture.source.name,
      sourceName: capture.source.name,
      sourceKind: capture.source.kind,
      quality: normalizeQuality(quality),
      hasAudio: Boolean(this.audioTrack),
      paused: false,
      startedAt: Date.now(),
      viewers: 0,
    }
    this.session = session
    this.setPhase('live')
    this.deps.patch({
      session,
      stream: capture.stream,
      source: capture.source,
      audioError,
      stats: null,
      encode: null,
    })
    this.broadcast({ t: 'announce', v: 2, s: session })
    this.deps.log(`开始共享：${capture.source.name}（${capture.source.width}×${capture.source.height}）`)
    this.startAnnouncer()
    this.startStats()
    return null
  }

  /** 重播会话（有人刚进房间 / 请求探测时）。 */
  announce() {
    if (this.session) this.broadcast({ t: 'announce', v: 2, s: this.session })
  }

  /**
   * 共享中切换来源。
   *
   * 原生采集换源必须重新过一次浏览器选择器；拿到新轨道后用 `replaceTrack`
   * 换进已有的 sender —— 协商、编码器、观众连接全都不动，画面不会闪断。
   */
  async switchSource(options: SwitchSourceOptions = {}): Promise<ShareFailure | null> {
    if (this.phase !== 'live' || !this.session) return null
    if (options.audioOnly) {
      // 只调整声音：重启音频泵，画面完全不动。
      await this.stopAudio()
      try {
        await this.startAudio()
        const session = { ...this.session, hasAudio: true }
        this.session = session
        this.deps.patch({ audioError: null, session })
        this.broadcast({ t: 'announce', v: 2, s: session })
        return null
      } catch (error) {
        const failure = classifyShareFailure(error, 'sourceAudio')
        this.deps.patch({ audioError: failure.message })
        return failure
      }
    }

    const quality = shareConfig.get().quality
    let next: NativeCapture
    try {
      next = await startNativeCapture(quality, { systemAudio: false })
    } catch (error) {
      if (this.phase !== 'live') return null
      const failure = classifyShareFailure(error, 'source')
      this.deps.patch({ failure: null })
      return failure
    }
    if (this.phase !== 'live' || !this.session) {
      next.dispose()
      return null
    }

    const previous = this.capture
    const previousDetach = this.detachEnded
    this.capture = next
    previousDetach?.()
    this.detachEnded = onCaptureEnded(next.track, () => {
      void this.stop('capture-ended')
    })
    previous?.dispose()

    for (const pc of this.peers.values()) {
      const sender = pc.getSenders().find((item) => item.track?.kind === 'video')
      if (sender) await sender.replaceTrack(next.track).catch(() => {})
    }

    const session: ShareSessionInfo = {
      ...this.session,
      name: next.source.name,
      sourceName: next.source.name,
      sourceKind: next.source.kind,
      quality: normalizeQuality(quality),
      hasAudio: Boolean(this.audioTrack),
      paused: this.paused,
    }
    this.session = session
    this.deps.patch({ session, source: next.source, stream: next.stream, stats: null })
    this.broadcast({ t: 'announce', v: 2, s: session })
    this.deps.log(`切换来源：${next.source.name}（${next.source.width}×${next.source.height}）`)
    // 新轨道的尺寸/帧率可能不同，发送参数要按新源重算。
    await this.reapplyBitrate(quality)
    return null
  }

  pause() {
    if (this.phase !== 'live' || !this.session || this.paused) return
    this.paused = true
    // 关掉轨道而不是停采集：enabled=false 时编码器发黑帧，几乎不占带宽，
    // 恢复时也不需要重新弹选择器。
    if (this.capture) this.capture.track.enabled = false
    const session = { ...this.session, paused: true }
    this.session = session
    this.deps.patch({ paused: true, session })
    this.broadcast({ t: 'pause', s: session.sid })
  }

  resume() {
    if (this.phase !== 'live' || !this.session || !this.paused) return
    this.paused = false
    if (this.capture) this.capture.track.enabled = true
    const session = { ...this.session, paused: false }
    this.session = session
    this.deps.patch({ paused: false, session })
    this.broadcast({ t: 'resume', s: session.sid })
  }

  /**
   * 共享中调整画质：只重下发编码参数。
   *
   * 原生采集按源尺寸全量抓帧，分辨率与帧率都在发送端缩放/限流，
   * 所以**任何档位都不需要重新采集**。
   */
  async updateQuality(quality: ShareQuality) {
    const next = normalizeQuality(quality)
    this.deps.applyQuality(next)
    const session = this.session
    if (!session) return
    let audioError: string | null = null
    if (next.systemAudio && !this.audioTrack) {
      try {
        await this.startAudio()
      } catch (error) {
        audioError = classifyShareFailure(error, 'sourceAudio').message
      }
    } else if (!next.systemAudio && this.audioTrack) {
      await this.stopAudio()
    }
    const updated = { ...session, quality: next, hasAudio: Boolean(this.audioTrack) }
    this.session = updated
    this.deps.patch({ session: updated, audioError })
    await this.reapplyBitrate(next)
    this.broadcast({ t: 'announce', v: 2, s: updated })
  }

  /** 清晰/流畅/均衡：只影响发送端策略，必要时同步 contentHint。 */
  async setDegradation(mode: Degradation) {
    this.degradation = mode
    await this.reapplyBitrate(shareConfig.get().quality)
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

  /** 采集端发来的「画面结束」（窗口被关闭）。 */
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
    // 重复 hello 不能重建连接：announce 重播、观众端重连探测都会让同一个观众
    // 连着发两次 hello。重建会把上一轮已经到达的 answer 丢在被关闭的旧 pc 上，
    // 新 pc 永远拿不到 remote description，ICE 就一直卡在 checking（实测复现）。
    const existing = this.peers.get(from)
    const alive =
      existing &&
      existing.connectionState !== 'failed' &&
      existing.connectionState !== 'closed' &&
      existing.iceConnectionState !== 'failed' &&
      existing.iceConnectionState !== 'closed'
    if (alive) {
      this.deps.log(`${name || from} 重复请求观看，复用现有连接`)
      return
    }
    this.deps.log(`${name || from} 请求观看，已允许，正在发 offer`)
    // piik 的协商方向：共享者把自己的轨道挂进 transceiver 再发 offer，
    // 观众只负责回 answer。比「观众发 recvonly offer、共享者 replaceTrack 回答案」
    // 少一次方向翻转，也让编码参数在 offer 前就写好。
    await this.sendOffer(from)
  }

  /** 给某个观众建连接并发出 offer（观众发来 hello 后调用，或重连时调用）。 */
  async sendOffer(from: string) {
    const session = this.session
    const capture = this.capture
    if (!session || !capture) return
    this.resetPeer(from)
    const config = shareConfig.get()
    let sdpSent = false
    const sendIce = (c: RTCIceCandidateInit) =>
      this.deps.send(from, { t: 'ice', s: session.sid, r: 'host', c })
    const pc = createPeer(iceServers(config), (candidate) => {
      if (sdpSent) void sendIce(candidate)
    })
    this.peers.set(from, pc)
    this.admitted.add(from)

    try {
      const video = pc.addTransceiver(capture.track, {
        direction: 'sendonly',
        streams: [capture.stream],
      })
      preferCodecs(video)
      const audio = pc.addTransceiver(this.audioTrack ?? 'audio', {
        direction: this.audioTrack ? 'sendonly' : 'inactive',
        streams: [capture.stream],
      })
      video.direction = 'sendonly'

      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      // 必须在 setLocalDescription 之后才能 setParameters：
      // 协商前调 setParameters 会抛 InvalidStateError（sender 还没 negotiated），
      // 旧代码把它放在 createOffer 之前并且 catch 掉异常，于是 maxBitrate 从未生效，
      // 编码器一直用 SDP 默认的 ~2.5Mbps —— 这就是「又糊又卡」的真正源头。
      const applied = await this.applyParams(video.sender, config.quality, capture.track)
      if (this.audioTrack) {
        await applySendParams(audio.sender, config.quality, this.degradation, this.audioTrack)
      }
      this.logSendParams(applied)

      const sdp = pc.localDescription?.sdp || offer.sdp || ''
      this.deps.send(from, { t: 'offer', s: session.sid, sdp })
      sdpSent = true
      this.deps.log(`已向 ${from} 发出 offer（${sdp.length} B）`)
      this.watchViewer(from, pc)
      const viewer = this.viewers.get(from)
      if (viewer) {
        this.viewers.set(from, { ...viewer, state: 'watching' })
        this.deps.patch({ viewers: [...this.viewers.values()] })
      }
      this.updateViewerCount()
    } catch (error) {
      this.deps.log(`向 ${from} 发 offer 失败：${error instanceof Error ? error.message : String(error)}`)
      this.closeViewer(from)
    }
  }

  /** 观众回 answer：落地远端描述，媒体通道就通了。 */
  async handleAnswer(from: string, sid: string, sdp: string) {
    const pc = this.peers.get(from)
    if (!pc || this.session?.sid !== sid) return
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp })
      this.deps.log(`${from} 已回 answer，等待画面`)
    } catch (error) {
      this.deps.log(`应用 answer 失败：${error instanceof Error ? error.message : String(error)}`)
      this.closeViewer(from)
    }
  }

  closeViewer(viewer: string) {
    this.resetPeer(viewer)
    this.admitted.delete(viewer)
    if (this.viewers.delete(viewer)) {
      this.deps.patch({ viewers: [...this.viewers.values()] })
      this.updateViewerCount()
    }
  }

  /** 只拆连接与统计，保留准入与观众条目。 */
  private resetPeer(viewer: string) {
    const pc = this.peers.get(viewer)
    if (pc) {
      pc.close()
      this.peers.delete(viewer)
    }
    this.pendingIce.delete(viewer)
    this.stopViewerStats(viewer)
    this.encodeSampler.delete(viewer)
  }

  /** 观众端的 ICE 先到达时挂起，等 remoteDescription 落地再灌入。 */
  async addRemoteCandidate(from: string, candidate: RTCIceCandidateInit) {
    const pc = this.peers.get(from)
    if (!pc || !pc.remoteDescription) {
      const list = this.pendingIce.get(from) ?? []
      if (list.length > 64) list.shift()
      list.push(candidate)
      this.pendingIce.set(from, list)
      return
    }
    await pc.addIceCandidate(candidate).catch(() => {})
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
    // 频道消息可能被后进房间的人错过：每 12 秒重播一次会话，成本只有几片文本。
    this.announceTimer = window.setInterval(() => {
      if (this.phase === 'live' && this.session) this.announce()
    }, 12_000)
  }

  private stopAnnouncer() {
    if (this.announceTimer != null) {
      window.clearInterval(this.announceTimer)
      this.announceTimer = null
    }
  }

  /** 采集轨道的实时参数（源尺寸、刷新率），供状态栏与诊断面板显示。 */
  private startStats() {
    this.stopStats()
    const tick = () => {
      const capture = this.capture
      if (!capture) return
      const settings = readTrackSettings(capture.track)
      const payload: ShareCaptureStats = {
        width: settings.width,
        height: settings.height,
        fps: Math.round(settings.fps),
        surface: settings.surface,
        ended: settings.ended,
      }
      this.deps.patch({ stats: payload })
    }
    tick()
    this.statsTimer = window.setInterval(tick, 1200)
  }

  private stopStats() {
    if (this.statsTimer != null) {
      window.clearInterval(this.statsTimer)
      this.statsTimer = null
    }
  }

  private releaseCapture() {
    this.detachEnded?.()
    this.detachEnded = null
    this.capture?.dispose()
    this.capture = null
  }

  private async release() {
    this.stopAnnouncer()
    this.stopStats()
    this.releaseCapture()
    await this.stopAudio()
    for (const pc of this.peers.values()) pc.close()
    this.peers.clear()
    this.pendingIce.clear()
    this.admitted.clear()
    for (const timer of this.statsTimers.values()) window.clearInterval(timer)
    this.statsTimers.clear()
    this.encodeSampler.clear()
    this.viewers.clear()
    this.paused = false
  }

  /** 共享端：WASAPI 进程回环（排除 RaySpeak 自身）→ AudioData → 音频轨。 */
  private async startAudio(): Promise<void> {
    const host = window as unknown as {
      AudioData?: new (init: Record<string, unknown>) => AudioFrameLike
      MediaStreamTrackGenerator?: new (init: { kind: 'audio' }) => GeneratedAudioTrack
    }
    const AudioDataCtor = host.AudioData
    const Generator = host.MediaStreamTrackGenerator
    if (!AudioDataCtor || !Generator) throw new Error('audio/unavailable|当前 WebView2 不支持音频轨生成')
    const { protocol } = await import('../protocol')
    const info = await protocol.shareAudioStart()
    const generator = new Generator({ kind: 'audio' })
    const writer = generator.writable.getWriter()
    this.audioWriter = writer
    this.audioTrack = generator
    const generation = ++this.audioGeneration
    const chunkFrames = Math.round(info.sampleRate / 50) // 20ms
    let timestamp = 0
    const loop = async () => {
      while (generation === this.audioGeneration) {
        let packet: ArrayBuffer
        try {
          packet = await protocol.shareAudioRead(chunkFrames)
        } catch {
          if (generation !== this.audioGeneration) break
          await sleep(120)
          continue
        }
        if (generation !== this.audioGeneration) break
        if (packet.byteLength < 4) {
          await sleep(8)
          continue
        }
        const samples = new Float32Array(packet)
        const frames = Math.floor(samples.length / info.channels)
        if (frames <= 0) {
          await sleep(8)
          continue
        }
        const audio = new AudioDataCtor({
          format: 'f32-planar',
          sampleRate: info.sampleRate,
          numberOfFrames: frames,
          numberOfChannels: info.channels,
          timestamp,
          data: samples,
        })
        timestamp += Math.round((frames / info.sampleRate) * 1_000_000)
        try {
          await writer.write(audio)
        } catch {
          audio.close()
          break
        }
        audio.close()
      }
    }
    void loop()
  }

  private async stopAudio() {
    this.audioGeneration += 1
    void this.audioWriter?.close().catch(() => {})
    this.audioWriter = null
    this.audioTrack?.stop()
    this.audioTrack = null
    const { protocol } = await import('../protocol')
    await protocol.shareAudioStop().catch(() => {})
  }

  /** 按当前采集轨道的真实尺寸/帧率下发发送参数。 */
  private applyParams(sender: RTCRtpSender, quality: ShareQuality, track: MediaStreamTrack) {
    const settings = readTrackSettings(track)
    return applySendParams(
      sender,
      quality,
      this.degradation,
      track,
      settings.fps,
      settings.width,
      settings.height,
    )
  }

  private async reapplyBitrate(quality: ShareQuality) {
    const capture = this.capture
    if (!capture) return
    for (const pc of this.peers.values()) {
      const sender = pc.getSenders().find((item) => item.track?.kind === 'video')
      if (sender) {
        const applied = await this.applyParams(sender, quality, capture.track)
        this.logSendParams(applied, '共享中画质')
      }
    }
  }

  private logSendParams(applied: AppliedSendParams, prefix = '发送参数') {
    this.deps.log(
      `${prefix}：${applied.ok ? '已生效' : '设置失败'} ${Math.round(applied.maxBitrate / 1_000_000)}Mbps · ${Math.round(applied.maxFramerate)}fps · 缩放 ${applied.scale.toFixed(2)} · ${applied.degradation}`,
    )
    if (!applied.ok && applied.error) {
      this.deps.log(`${prefix}被浏览器拒绝：${applied.error}`)
    }
  }

  private watchViewer(viewer: string, pc: RTCPeerConnection) {
    this.stopViewerStats(viewer)
    let lastChanges = 0
    let loggedCodec = ''
    const timer = window.setInterval(() => {
      const previous = this.encodeSampler.get(viewer) ?? null
      void sampleOutbound(pc, previous)
        .then((sample) => {
          if (!sample) return
          this.encodeSampler.set(viewer, sample.cursor)
          this.deps.patch({ encode: sample.encode })
          // 落到软编就会 CPU 受限、帧率被砍一半（实测 VP8 把 60fps 压成 30fps）。
          // 协商结果只在连接建立时决定一次，不记一条日志的话只能靠截图猜。
          const codec = sample.encode.codec || 'unknown'
          if (codec !== loggedCodec) {
            loggedCodec = codec
            const soft = /vp8|vp9|av1/i.test(codec)
            this.deps.log(
              `编码器：${codec}${sample.encode.encoder ? `（${sample.encode.encoder}）` : ''}` +
                (soft ? ' · 软件编码，高分辨率下容易掉帧' : ''),
            )
          }
          // 编码器偷偷降分辨率就是用户说的「糊」，必须留痕，否则只能靠猜。
          if (sample.encode.resolutionChanges > lastChanges) {
            lastChanges = sample.encode.resolutionChanges
            this.deps.log(
              `编码器降分辨率 ${sample.encode.resolutionChanges} 次（当前 ${sample.encode.width}×${sample.encode.height}，${sample.encode.limitation}）`,
            )
          }
          const item = this.viewers.get(viewer)
          if (item) {
            this.viewers.set(viewer, {
              ...item,
              bitrateKbps: sample.encode.bitrateKbps,
              rttMs: sample.transport.rttMs || null,
              limitation: sample.encode.limitation,
              path: sample.transport.path as TransportPath,
            })
            this.deps.patch({ viewers: [...this.viewers.values()] })
          }
        })
        .catch(() => {})
    }, 1000)
    this.statsTimers.set(viewer, timer)
  }

  private stopViewerStats(viewer: string) {
    const timer = this.statsTimers.get(viewer)
    if (timer != null) {
      window.clearInterval(timer)
      this.statsTimers.delete(viewer)
    }
  }
}

/** 保留导出：画质档位的帧率上限仍可能被外部引用。 */
export { resolveSendFps }
