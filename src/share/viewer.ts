// 观看者（Viewer）状态机。
//
// 对照 Piik 的 Viewer 页：
// - stage: idle → joining → waiting/playing → paused/ended/error；
// - `joining` 覆盖「请求加入 + 协商 + 等首帧」，每一步都有明确超时，不会无限转圈；
// - 自动播放被拦截不是失败：进入 `waiting`，用户点一下即可（Piik 的 needs-play）；
// - 链路断开自动重连（最多 3 次，指数退避）；重连只重建媒体，不动会话身份；
// - 观众只做接收，暂停是本地遮罩，不会影响共享者或其他观众。

import { iceServers, shareConfig } from './config'
import { createPeer, sampleInbound } from './encode'
import { classifyShareFailure, denialFailure } from './failure'
import type { SignalMessage } from './signals'
import type {
  ShareFailure,
  ShareSessionInfo,
  TransportStats,
  ViewerState,
} from './types'

const WELCOME_TIMEOUT = 6_000
const OFFER_TIMEOUT = 8_000
const MAX_RETRIES = 3

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export interface ViewerDeps {
  patch: (patch: Partial<ViewerState>) => void
  send: (to: string, message: SignalMessage) => void
  selfName: () => string
  log: (line: string) => void
}

export class ViewShare {
  private generation = 0
  private stage: ViewerState['stage'] = 'idle'
  private session: ShareSessionInfo | null = null
  private pc: RTCPeerConnection | null = null
  private stream: MediaStream | null = null
  private pendingIce: RTCIceCandidateInit[] = []
  private statsTimer: number | null = null
  private waiters: {
    welcome?: (message: Extract<SignalMessage, { t: 'welcome' | 'deny' }>) => void
    offer?: (message: { s: string; sdp: string }) => void
    refuse?: (failure: ShareFailure) => void
  } = {}
  private audioMuted = false
  private localPaused = false
  private expectingAudio = false
  private retries = 0
  /** 共享者明确拒绝（容量/PIN）：不重试，直接给出失败。 */
  private denied: ShareFailure | null = null

  constructor(private deps: ViewerDeps) {}

  get currentSid(): string | null {
    return this.session?.sid ?? null
  }

  get expectsAudio(): boolean {
    return this.expectingAudio
  }

  /** 开始观看。返回 null 表示已进入观看流程；失败时状态已更新。 */
  async watch(session: ShareSessionInfo, pin = '', isRetry = false): Promise<ShareFailure | null> {
    if (!isRetry) {
      this.generation += 1
      this.retries = 0
    }
    const generation = this.generation
    this.denied = null
    this.session = session
    this.expectingAudio = session.hasAudio
    this.setStage('joining')
    this.deps.patch({
      sid: session.sid,
      hostId: session.hostId,
      hostName: session.hostName || session.name,
      failure: null,
      needsPlay: false,
      stream: this.stream,
      retries: this.retries,
    })

    const joined = await this.negotiate(session, pin, generation)
    if (generation !== this.generation) return null
    if (joined) return null
    if (this.denied) return this.denied

    // 一次失败后按 Piik 的做法重试到上限：多数是 ICE 需要重新收集候选。
    while (this.retries < MAX_RETRIES && generation === this.generation) {
      this.retries += 1
      this.deps.patch({ retries: this.retries, stage: 'joining' })
      this.deps.log(`观看重连（${this.retries}/${MAX_RETRIES}）`)
      await sleep(600 * this.retries)
      if (generation !== this.generation) return null
      const retried = await this.negotiate(session, pin, generation)
      if (generation !== this.generation) return null
      if (retried) return null
      if (this.denied) return this.denied
    }
    if (generation !== this.generation) return null
    return this.fail('transport/timeout|等待画面超时', 'transport')
  }

  /** 共享者暂停/恢复。只改覆盖层，不动连接。 */
  onPaused(sid: string) {
    if (this.session?.sid !== sid) return
    if (this.stage === 'playing') this.setStage('paused')
  }

  onResumed(sid: string) {
    if (this.session?.sid !== sid) return
    if (this.stage === 'paused') this.setStage(this.localPaused ? 'paused' : 'playing')
  }

  onRemoteEnd(sid: string) {
    if (this.session && this.session.sid !== sid) return
    void this.stop('remote')
  }

  acceptOffer(message: { s: string; sdp: string }) {
    if (this.session?.sid !== message.s) return
    this.waiters.offer?.(message)
  }

  acceptWelcome(message: { s: string; audio: boolean }) {
    if (this.session?.sid !== message.s) return
    this.expectingAudio = message.audio
    this.waiters.welcome?.({ t: 'welcome', s: message.s, host: '', name: '', audio: message.audio })
  }

  acceptDenial(message: { s: string; code: string; message: string }) {
    if (this.session && message.s && this.session.sid !== message.s) return
    const failure = denialFailure(message.code, message.message)
    this.denied = failure
    // 先结束等待中的握手，再由状态机把失败展示出来（不重试）。
    this.waiters.refuse?.(failure)
  }

  async addRemoteCandidate(candidate: RTCIceCandidateInit) {
    const pc = this.pc
    if (!pc || !pc.remoteDescription) {
      if (this.pendingIce.length < 64) this.pendingIce.push(candidate)
      return
    }
    await pc.addIceCandidate(candidate).catch(() => {})
  }

  toggleAudio(): boolean {
    this.audioMuted = !this.audioMuted
    const stream = this.stream
    if (stream) {
      for (const track of stream.getAudioTracks()) track.enabled = !this.audioMuted
    }
    this.deps.patch({ audioMuted: this.audioMuted })
    return this.audioMuted
  }

  toggleLocalPause(): boolean {
    this.localPaused = !this.localPaused
    const stream = this.stream
    if (stream) {
      for (const track of stream.getTracks()) track.enabled = !this.localPaused
    }
    this.deps.patch({ localPaused: this.localPaused })
    return this.localPaused
  }

  markNeedsPlay() {
    if (this.stage === 'playing') return
    this.setStage('waiting')
    this.deps.patch({ needsPlay: true })
  }

  confirmPlayed() {
    this.localPaused = false
    this.setStage('playing')
    this.deps.patch({ needsPlay: false, localPaused: false })
  }

  async stop(reason: 'user' | 'remote' | 'link' = 'user') {
    const session = this.session
    this.generation += 1
    if (session) this.deps.send(session.hostId, { t: 'bye', s: session.sid })
    await this.release()
    this.session = null
    this.setStage('ended')
    this.deps.patch({
      sid: null,
      hostId: null,
      hostName: '',
      stream: null,
      transport: null,
      needsPlay: false,
      localPaused: false,
      retries: 0,
    })
    if (reason === 'link') this.deps.log('控制面断开，已退出观看')
  }

  /**
   * 回到 idle（观众页的「返回 / 停止观看」用）。
   *
   * `stop()` 只把 stage 置为 `ended`，界面要留着「共享已结束」覆盖层让用户知道发生了什么；
   * 但用户主动退出后必须能回到干净状态，否则 `viewer.stage !== 'idle'` 会让工具栏和舞台
   * 永远停在观看模式——这正是「停止观看后页面回不去」的根因。
   */
  async reset() {
    this.generation += 1
    await this.release()
    this.session = null
    this.denied = null
    this.retries = 0
    this.localPaused = false
    this.expectingAudio = false
    this.waiters = {}
    this.setStage('idle')
    this.deps.patch({
      sid: null,
      hostId: null,
      hostName: '',
      stream: null,
      transport: null,
      needsPlay: false,
      localPaused: false,
      retries: 0,
      failure: null,
    })
  }

  // ---------- 内部 ----------

  private setStage(stage: ViewerState['stage']) {
    this.stage = stage
    this.deps.patch({ stage })
  }

  private fail(raw: string, action: Parameters<typeof classifyShareFailure>[1]): ShareFailure {
    const failure = classifyShareFailure(new Error(raw), action)
    this.setStage('error')
    this.deps.patch({ failure })
    void this.release()
    return failure
  }

  /**
   * 请求加入 → 等共享者的 offer → 回 answer。返回 true 表示已进入播放阶段。
   *
   * 协商方向与 piik 一致：**共享者发 offer**（它才是持轨道的一方），
   * 观众只负责回 answer。旧实现反过来让观众发 recvonly offer、共享者
   * `replaceTrack` 再回答案，多了一次方向翻转，也更容易在编码参数上出错。
   */
  private async negotiate(
    session: ShareSessionInfo,
    pin: string,
    generation: number,
  ): Promise<boolean> {
    this.deps.send(session.hostId, {
      t: 'hello',
      v: 2,
      s: session.sid,
      name: this.deps.selfName(),
      pin,
    })
    this.deps.log(`已请求加入（${session.hostName || session.hostId} 的共享）`)
    const allowed = await this.waitForWelcome(generation)
    if (generation !== this.generation) return false
    if (!allowed) return false
    this.deps.log('共享者已允许，等待 offer')

    // hello 的应答里已经说明有没有声音；offer 到达后就按它的 m-line 回答案。
    const offer = await this.waitForOffer(generation)
    if (generation !== this.generation) return false
    if (!offer) {
      this.deps.log('没有收到 offer（共享者可能没收到 hello）')
      return false
    }
    this.deps.log(`收到 offer（${offer.sdp.length} B），回 answer`)

    this.closePeer()
    const config = shareConfig.get()
    let sdpSent = false
    const sendIce = (c: RTCIceCandidateInit) =>
      this.deps.send(session.hostId, { t: 'ice', s: session.sid, r: 'viewer', c })
    const pc = createPeer(iceServers(config), (candidate) => {
      if (sdpSent) void sendIce(candidate)
    })
    this.pc = pc
    pc.ontrack = (event) => {
      const stream = event.streams[0] ?? new MediaStream([event.track])
      if (event.track.kind === 'audio' && this.audioMuted) event.track.enabled = false
      if (event.track.kind === 'video' && this.localPaused) event.track.enabled = false
      this.stream = stream
      this.deps.patch({ stream })
      if (this.stage !== 'playing') {
        this.setStage('playing')
        this.deps.patch({ needsPlay: false })
      }
    }
    pc.oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState
      if (state === 'failed') this.deps.log('ICE 连接失败')
      if (state === 'disconnected' && this.stage === 'playing') {
        this.deps.log('画面连接中断，尝试重连')
        this.setStage('joining')
      }
    }
    this.watchStats(pc, generation)

    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp })
      const answer = await pc.createAnswer()
      await pc.setLocalDescription(answer)
      const sdp = pc.localDescription?.sdp || answer.sdp || ''
      this.deps.send(session.hostId, { t: 'answer', s: session.sid, sdp })
      sdpSent = true
      this.deps.log(`已回 answer（${sdp.length} B），等待画面`)
    } catch (error) {
      this.deps.log(`协商失败：${error instanceof Error ? error.message : String(error)}`)
      return false
    }
    this.expectingAudio = pc.getReceivers().some((receiver) => receiver.track.kind === 'audio')
    return true
  }

  /** 打开 pause 断言用：当前页脚的 transport 统计需要知道自己有没有音频轨。 */
  get wantsAudio(): boolean {
    return this.expectingAudio
  }

  private waitForWelcome(generation: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        this.waiters.welcome = undefined
        this.waiters.refuse = undefined
        resolve(false)
      }, WELCOME_TIMEOUT)
      const done = (ok: boolean) => {
        window.clearTimeout(timer)
        this.waiters.welcome = undefined
        this.waiters.refuse = undefined
        resolve(ok)
      }
      this.waiters.welcome = (message) => {
        if (generation !== this.generation) return done(false)
        done(message.t === 'welcome')
      }
      this.waiters.refuse = (failure) => {
        this.waiters.refuse = undefined
        if (generation !== this.generation) return done(false)
        window.clearTimeout(timer)
        this.setStage('error')
        this.deps.patch({ failure })
        done(false)
      }
    })
  }

  private waitForOffer(generation: number): Promise<{ s: string; sdp: string } | null> {
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        this.waiters.offer = undefined
        resolve(null)
      }, OFFER_TIMEOUT)
      this.waiters.offer = (message) => {
        window.clearTimeout(timer)
        this.waiters.offer = undefined
        resolve(generation === this.generation ? message : null)
      }
    })
  }

  private watchStats(pc: RTCPeerConnection, generation: number) {
    if (this.statsTimer != null) window.clearInterval(this.statsTimer)
    this.statsTimer = window.setInterval(() => {
      if (generation !== this.generation) return
      void sampleInbound(pc)
        .then((stats) => {
          if (stats && generation === this.generation) {
            this.deps.patch({ transport: stats as TransportStats })
          }
        })
        .catch(() => {})
    }, 1500)
  }

  private closePeer() {
    if (this.statsTimer != null) {
      window.clearInterval(this.statsTimer)
      this.statsTimer = null
    }
    this.pc?.close()
    this.pc = null
    this.pendingIce = []
  }

  private async release() {
    this.closePeer()
    for (const track of this.stream?.getTracks() ?? []) track.stop()
    this.stream = null
  }
}
