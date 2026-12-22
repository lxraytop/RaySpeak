// 媒体面：编码参数、编解码器优先级与实测统计。
//
// 与 Piik 的分工一致：**编码交给 WebRTC 自己**。我们不自己写编码器，只负责三件事：
// 1. 指定优先编解码器（Windows 上 H.264 走 MediaFoundation 硬编，VP8/VP9 常常是软编）；
// 2. 下发目标码率 / 帧率上限与降级策略（`setParameters` 可热更新，不必重协商）；
// 3. 读取真实统计（发送码率、可用上行、受限原因、链路类型），供界面显示而不是猜。
//
// 直连场景没有 SFU 的分层编码，所以「自适应」= 发送端参数 + 浏览器自己的带宽估计。

import type {
  ShareEncodeStats,
  ShareQuality,
  TransportPath,
  TransportStats,
} from './types'
import { downscaleFor, resolveSendFps, screenBitrate } from './quality'

export type Degradation = 'balanced' | 'resolution' | 'framerate'

/**
 * 编解码器排序。
 *
 * H.264 **无条件**排在最前：Windows 上它走 MediaFoundation 硬编，VP8/VP9 基本是软编。
 * 实测教训：1120×678 的窗口共享一旦落到 VP8 软编，CPU 立刻吃紧，编码帧率被压到 30fps
 * （采集仍在 60fps），码率也只跑得到 1.4Mbps。
 *
 * 同为 H.264 时按 profile 排——Main(4d) > Constrained Baseline(42e) > Baseline(420)：
 * 屏幕内容满是锐利文字与表格线，Main 的 CABAC 熵编码在同码率下明显更清楚。
 *
 * **不要试图按 level 挑**。WebView2 的 `getCapabilities` 只给 `profile-level-id=42001f`
 * 之类的 Level 3.1 声明，但都带 `level-asymmetry-allowed=1`，实际编码尺寸由编码器决定。
 * 实测（真实 WebView2 + 环回）用这套默认能力就能编出 1920×1200、0 次降分辨率。
 *
 * 分数必须**分档隔离**，不能共用一个连续区间：Chromium 的 `getCapabilities` 默认把 VP8
 * 排在最前，一旦 H.264 的某个 profile 与 VP8 得分相同，稳定排序会让 VP8 留在前面。
 */
function rankCodec(codec: RTCRtpCodec): number {
  const mime = codec.mimeType.toLowerCase()
  if (mime.includes('h264')) {
    const fmtp = codec.sdpFmtpLine ?? ''
    const profile = /profile-level-id=([0-9a-f]{4})/i.exec(fmtp)?.[1]?.toLowerCase() ?? ''
    // packetization-mode=1（非交错）优先：这是 WebRTC 的常规模式。
    const mode = /packetization-mode=(\d)/i.exec(fmtp)?.[1] === '0' ? 1 : 0
    const profileRank = profile.startsWith('64') ? 0 : profile.startsWith('4d') ? 1 : profile.startsWith('42e') ? 2 : 3
    return -100 + profileRank * 2 + mode
  }
  if (mime.includes('vp9')) return 10
  if (mime.includes('av1')) return 11
  if (mime.includes('vp8')) return 12
  return 20
}

export function preferCodecs(transceiver: RTCRtpTransceiver) {
  try {
    const capabilities = RTCRtpSender.getCapabilities?.('video')
    if (!capabilities?.codecs.length || typeof transceiver.setCodecPreferences !== 'function') {
      return
    }
    transceiver.setCodecPreferences(
      [...capabilities.codecs].sort((a, b) => rankCodec(a) - rankCodec(b)),
    )
  } catch {
    /* 旧版 WebView2 不支持时保持默认协商结果 */
  }
}

/** 新建观众连接。P2P 直连优先，TURN 只作为打洞失败时的兜底。 */
export function createPeer(
  iceServers: RTCIceServer[],
  onCandidate: (candidate: RTCIceCandidateInit) => void,
): RTCPeerConnection {
  const pc = new RTCPeerConnection({
    iceServers,
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
    iceCandidatePoolSize: 0,
  })
  pc.onicecandidate = (event) => {
    if (event.candidate) onCandidate(event.candidate.toJSON())
  }
  return pc
}

/**
 * 等候选收集结束（最多 `maxMs`），然后返回。
 *
 * 为什么要等：TeamSpeak 文本消息是要限速的（服务器有泛洪保护），
 * 逐条 trickle 一个观众就会多出好几条消息。先收齐候选再一次性发 SDP，
 * 候选已经写在 `a=candidate` 行里，整个 offer/answer 只需一条信令；
 * 超时后仍然发，再补发迟到的候选（TURN 的 relay 候选常常慢半拍）。
 */
export function gatherCandidates(pc: RTCPeerConnection, maxMs = 1200): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      pc.removeEventListener('icegatheringstatechange', onChange)
      resolve()
    }
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish()
    }
    const timer = window.setTimeout(finish, maxMs)
    pc.addEventListener('icegatheringstatechange', onChange)
  })
}

/** 把码率、帧率上限与降级偏好写进发送端。失败时保留协商默认值，不打断共享。 */
export interface AppliedSendParams {
  /** setParameters 是否被浏览器接受；false 表示仍用 SDP 默认值 */
  ok: boolean
  maxBitrate: number
  maxFramerate: number
  degradation: string
  scale: number
  error?: string
}

/** 读回发送参数，确认 maxBitrate / 分辨率策略真的落到了编码器上。 */
export function readSendParams(sender: RTCRtpSender): Omit<AppliedSendParams, 'ok'> {
  const params = sender.getParameters()
  const encoding = params.encodings?.[0]
  const downscale = encoding?.scaleResolutionDownBy ?? 1
  return {
    maxBitrate: encoding?.maxBitrate ?? 0,
    maxFramerate: encoding?.maxFramerate ?? 0,
    degradation: params.degradationPreference ?? 'default',
    // `scaleResolutionDownBy` 是「缩小倍数」（如 1.67×），不是输出比例。
    // 对 UI / 日志仍沿用 `scaleFor` 的比例语义：1 = 不缩放，0.6 = 缩到 60%。
    scale: downscale > 0 ? 1 / downscale : 1,
  }
}

/**
 * 下发发送参数：码率、帧率、缩放与降级偏好。
 *
 * `sourceWidth/sourceHeight` 是采集轨道的原生尺寸：缩放在**发送端**做，
 * 所以改分辨率不需要重新采集（也就不会让用户再选一次画面）。
 */
export async function applySendParams(
  sender: RTCRtpSender,
  quality: ShareQuality,
  degradation: Degradation,
  track?: MediaStreamTrack | null,
  measuredFps = 0,
  sourceWidth = 0,
  sourceHeight = 0,
): Promise<AppliedSendParams> {
  try {
    if (track) {
      // contentHint 直接改变 Chromium 的丢帧策略：'text' 倾向「少帧高保真」，
      // 均衡/流畅都用 'motion'，靠码率而不是丢帧控画质。
      track.contentHint = degradation === 'resolution' ? 'text' : 'motion'
    }
    const params = sender.getParameters()
    if (!params.encodings?.length) params.encodings = [{}]
    params.encodings[0].maxBitrate = screenBitrate(quality, measuredFps, sourceWidth, sourceHeight)
    // 发送帧率必须与「采集能产出的帧率」对齐。
    //
    // 若这里写的值高于采集实际交付的帧率，编码器会一直认为「还差一半帧没发」，
    // pacer 队列积压，WebRTC 的 `qualityLimitationReason` 就报 `bandwidth`——
    // 用户看到的「网络带宽不足」是这么来的，跟真实链路带宽无关。
    // 反过来写低了又会白白丢帧，所以用实测值自适应（见 resolveSendFps）。
    params.encodings[0].maxFramerate = resolveSendFps(quality, measuredFps)
    // 分辨率档位在发送端缩放：原画档是 1（不缩放），1080p 档对 1920×1200 是 0.9。
    //
    // 注意 WebRTC 的 `scaleResolutionDownBy` 要求 **>= 1**，它的语义是「缩小多少倍」。
    // `scaleFor` 返回的是输出/源比例（<= 1），必须取倒数再下发。直接把 0.6 写进去会被
    // Chromium 拒绝整组参数：maxBitrate、maxFramerate 和分辨率策略一起失效，只剩 SDP 默认值。
    params.encodings[0].scaleResolutionDownBy = downscaleFor(
      quality.resolution,
      sourceWidth,
      sourceHeight,
    )
    params.degradationPreference =
      degradation === 'resolution'
        ? 'maintain-resolution'
        : degradation === 'framerate'
          ? 'maintain-framerate'
          : 'balanced'
    await sender.setParameters(params)
    const applied = readSendParams(sender)
    return { ok: true, ...applied }
  } catch (error) {
    // 部分 WebView2 版本会整体拒绝这组参数（比如不认 degradationPreference）：
    // 那样 maxBitrate 会静默退回 SDP 默认的 ~2.5Mbps，编码分辨率随之腰斩，
    // 用户只看到「又糊又卡」。把失败明确报出来，别再吞掉。
    return {
      ok: false,
      maxBitrate: 0,
      maxFramerate: 0,
      degradation: 'default',
      scale: 1,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

interface OutboundStat extends RTCStats {
  kind?: string
  codecId?: string
  mimeType?: string
  framesPerSecond?: number
  frameWidth?: number
  frameHeight?: number
  qualityLimitationReason?: string
  /** 累计降分辨率次数：>0 说明编码器真的把画面缩小过（观众看到「糊」的直接证据） */
  qualityLimitationResolutionChanges?: number
  encoderImplementation?: string
  bytesSent?: number
  packetsSent?: number
  framesEncoded?: number
  totalEncodeTime?: number
  targetBitrate?: number
  /** 旧版 Chromium 的「已选中」标记；新版只给 nominated + state */
  selected?: boolean
  nominated?: boolean
  state?: string
  writable?: boolean
  availableOutgoingBitrate?: number
  currentRoundTripTime?: number
  localCandidateId?: string
  remoteCandidateId?: string
  candidateType?: string
  packetsReceived?: number
  packetsLost?: number
  jitter?: number
}

/**
 * 选出真正在用的候选对。
 *
 * 早期实现读的是 `stat.selected`，但 Chromium 早已把它换成 `nominated` + `state`：
 * 读 `selected` 永远是 undefined，于是「链路可用 / RTT / 丢包 / 路径」全部取不到值，
 * 诊断面板一片「—」，也无法区分「真带宽不足」和「编码器排队」。
 *
 * 优先 `nominated && state === 'succeeded'`；个别版本 nominated 迟到，退回 succeeded；
 * 再退回旧字段 `selected` 兜底老 WebView2。
 */
function pickActivePair(stats: Map<string, OutboundStat>): OutboundStat | undefined {
  const pairs: OutboundStat[] = []
  for (const stat of stats.values()) {
    if (stat.type === 'candidate-pair') pairs.push(stat)
  }
  const succeeded = pairs.filter((pair) => pair.state === 'succeeded')
  return (
    succeeded.find((pair) => pair.nominated === true) ??
    succeeded[0] ??
    pairs.find((pair) => pair.selected === true) ??
    undefined
  )
}

function pathOf(stats: Map<string, OutboundStat>, pair: OutboundStat | undefined): TransportPath {
  if (!pair) return 'unknown'
  const local = pair.localCandidateId ? stats.get(pair.localCandidateId) : undefined
  const remote = pair.remoteCandidateId ? stats.get(pair.remoteCandidateId) : undefined
  if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') return 'relay'
  if (local?.candidateType === 'host' || local?.candidateType === 'srflx') return 'direct'
  return 'unknown'
}

export interface OutboundSample {
  encode: ShareEncodeStats
  transport: TransportStats
  /** 下次调用要回传的累计值，用于换算瞬时码率 */
  cursor: { bytes: number; at: number }
}

/**
 * 采样一次发送端统计。
 *
 * `previous` 用于把累计字节数换算成瞬时码率：WebRTC 只给累计值，
 * 界面要的是「现在多少 Mbps」。
 */
export async function sampleOutbound(
  pc: RTCPeerConnection,
  previous: { bytes: number; at: number } | null,
): Promise<OutboundSample | null> {
  const report = await pc.getStats()
  const stats = new Map<string, OutboundStat>()
  report.forEach((raw) => stats.set(raw.id, raw as OutboundStat))
  const pair = pickActivePair(stats)
  const availableKbps = Math.round((pair?.availableOutgoingBitrate ?? 0) / 1000)
  const path = pathOf(stats, pair)
  const rttMs = Math.round((pair?.currentRoundTripTime ?? 0) * 1000)

  // 观众通过 RTCP 回报的接收情况在 `remote-inbound-rtp` 里；没有它就只能全填 0。
  // 个别版本不给 `kind`，所以先按 kind 找，找不到再退到任意一条视频相关的记录。
  let remote: OutboundStat | undefined
  for (const stat of stats.values()) {
    if (stat.type !== 'remote-inbound-rtp') continue
    if (stat.kind === 'video') {
      remote = stat
      break
    }
    if (!remote) remote = stat
  }
  const received = remote?.packetsReceived ?? 0
  const lost = remote?.packetsLost ?? 0

  for (const stat of stats.values()) {
    if (stat.type !== 'outbound-rtp' || stat.kind !== 'video') continue
    const codec = stat.codecId ? stats.get(stat.codecId) : undefined
    const now = performance.now()
    const bytes = stat.bytesSent ?? 0
    const kbps =
      previous && now > previous.at && bytes >= previous.bytes
        ? ((bytes - previous.bytes) * 8) / (now - previous.at)
        : 0
    const framesEncoded = stat.framesEncoded ?? 0
    return {
      cursor: { bytes, at: now },
      encode: {
        fps: Math.round(stat.framesPerSecond ?? 0),
        width: stat.frameWidth ?? 0,
        height: stat.frameHeight ?? 0,
        bitrateKbps: Math.round(kbps),
        availableKbps,
        limitation: stat.qualityLimitationReason ?? 'none',
        encoder: stat.encoderImplementation ?? '',
        codec: (codec?.mimeType ?? '').replace(/^video\//i, ''),
        targetKbps: Math.round((stat.targetBitrate ?? 0) / 1000),
        encodeMs:
          framesEncoded > 0 ? Math.round(((stat.totalEncodeTime ?? 0) / framesEncoded) * 10000) / 10 : 0,
        resolutionChanges: stat.qualityLimitationResolutionChanges ?? 0,
      },
      transport: {
        rttMs,
        jitterMs: Math.round((remote?.jitter ?? 0) * 1000),
        lostPercent: received + lost > 0 ? Math.round((lost / (received + lost)) * 1000) / 10 : 0,
        path,
      },
    }
  }
  return null
}

/** 接收端统计：观众侧用它显示「实际收到多少、丢了多少、走的哪条路」。 */
export async function sampleInbound(pc: RTCPeerConnection): Promise<TransportStats | null> {
  const report = await pc.getStats()
  const stats = new Map<string, OutboundStat>()
  report.forEach((raw) => stats.set(raw.id, raw as OutboundStat))
  const pair = pickActivePair(stats)
  let inbound: OutboundStat | undefined
  for (const stat of stats.values()) {
    if (stat.type === 'inbound-rtp' && stat.kind === 'video') {
      inbound = stat
      break
    }
  }
  if (!inbound && !pair) return null
  const received = inbound?.packetsReceived ?? 0
  const lost = inbound?.packetsLost ?? 0
  const jitter = inbound?.jitter ?? 0
  return {
    rttMs: Math.round((pair?.currentRoundTripTime ?? 0) * 1000),
    jitterMs: Math.round(jitter * 1000),
    lostPercent: received + lost > 0 ? Math.round((lost / (received + lost)) * 1000) / 10 : 0,
    path: pathOf(stats, pair),
  }
}

/**
 * 把 `qualityLimitationReason` 翻译成人话。
 *
 * 关键点：**不能只看 `bandwidth` 就说「网络带宽不足」**。两个常见误报：
 * 1. 编码器只要觉得「这一帧没赶上」就报 bandwidth，常见原因是发送帧率写得比
 *    采集能交付的帧率高（pacer 积压），跟真实链路带宽无关；
 * 2. 画面静止时 WebRTC 的带宽估计根本不爬升（实测停在 5 Mbps），拿它跟 20 Mbps
 *    的目标比必然判成「不足」，但观众侧 0 丢包、分辨率也没降过。
 *
 * 所以判据以「观众实际看到的画面有没有被降过分辨率」为准。
 */
export function limitationText(
  limitation: string,
  bitrateKbps: number,
  capMbps: number,
  availableKbps = 0,
  resolutionChanges = 0,
): string {
  if (limitation === 'bandwidth') {
    // 画面从没被缩小过：观众看到的是完整分辨率，链路就没吃紧。
    if (resolutionChanges === 0) {
      return availableKbps > 0 && availableKbps / 1000 >= capMbps * 0.8
        ? '编码器排队（链路充足）'
        : '码率按需爬升中'
    }
    if (availableKbps > 0) {
      return availableKbps / 1000 >= capMbps * 0.8 ? '编码器排队（链路充足）' : '网络带宽不足'
    }
    return bitrateKbps / 1000 >= capMbps * 0.8 ? '已达码率上限' : '编码器限流'
  }
  if (limitation === 'cpu') return 'CPU 受限'
  if (limitation === 'other') return '编码受限'
  return '不受限'
}
