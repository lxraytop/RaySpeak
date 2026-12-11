// 屏幕共享的领域模型。
//
// 拓扑与 Piik 一致：**控制面与媒体面分离**。
// - 控制面（`link.ts` / `relay.ts`）：会话归属、加入与拒绝、SDP/ICE 交换、状态同步。
//   默认复用已经连通的 TeamSpeak 服务器，也可切到自建中继。
// - 媒体面（`host.ts` / `viewer.ts`）：WebRTC P2P，画面不进入 TeamSpeak 服务器。
//
// 所有失败都是结构化对象（code + 排障清单），界面不直接展示异常原文。

/** 控制面提供方：`server` 走 TeamSpeak 服务器，`relay` 走自建 WebSocket 中继。 */
/** 控制面形态：`local` = 房主自带服务端（piik 的做法）；`relay` = 连自建中继。 */
export type ShareProvider = 'local' | 'relay'

/** 信令阶段。`ready` 只表示「能收发信令」，不代表媒体已连通。 */
export type LinkPhase = 'off' | 'listening' | 'joining' | 'ready' | 'error'

/** 房间成员。`id` 由信令服务分配，只在本次会话内有效，正好当作对端地址。 */
export interface LinkPeer {
  id: string
  name: string
  role: 'host' | 'viewer'
  me: boolean
}

export interface LinkStatus {
  provider: ShareProvider
  phase: LinkPhase
  /** 邀请码里的房间名 */
  room: string
  selfId: string
  hostId: string
  peers: LinkPeer[]
  /** 房主：本机可达地址；观众：对端地址 */
  url: string
  port: number
  lanIp: string
  error: string | null
}

export interface ShareQuality {
  resolution: number
  frameRate: number
  bitrateMbps: number
  /**
   * 共享声音。抓什么声音由**采集来源**决定：
   * - 整个屏幕：除 RaySpeak 自身外的全部桌面声音；
   * - 某个窗口：只抓该窗口所属进程（及其子进程）的声音。
   */
  systemAudio: boolean
}

export type SourceKind = 'monitor' | 'window'

export interface ShareCaptureSource {
  id: string
  name: string
  kind: SourceKind
  width: number
  height: number
  primary: boolean
}

/** 一条已通告的共享会话。`hostId` 是控制面里的对端标识。 */
export interface ShareSessionInfo {
  sid: string
  hostId: string
  hostName: string
  /** 会话显示名（默认取来源名） */
  name: string
  sourceName: string
  sourceKind: SourceKind
  quality: ShareQuality
  hasAudio: boolean
  paused: boolean
  startedAt: number
  viewers: number
}

/** 采集侧实测值（来自真实采集轨道，不是设置项）。 */
export interface ShareCaptureStats {
  width: number
  height: number
  /** 采集轨道声明的帧率（显示器刷新率） */
  fps: number
  /** `monitor` / `window` / `browser` */
  surface: string
  /** 轨道已结束（用户从浏览器浮条停止了共享） */
  ended: boolean
}

/** 发送端 getStats() 的真实编码结果。 */
export interface ShareEncodeStats {
  fps: number
  width: number
  height: number
  bitrateKbps: number
  availableKbps: number
  limitation: string
  encoder: string
  codec: string
  /** 编码器当前瞄准的码率（kbps）；0 表示浏览器没给 */
  targetKbps: number
  /** 实测单帧编码耗时（ms），由 totalEncodeTime / framesEncoded 换算 */
  encodeMs: number
  /** 编码器累计降分辨率次数；>0 说明画面被缩小过 */
  resolutionChanges: number
  /** Rust 媒体链路重建次数（共享中切画质档位 / 改分辨率 / 换显示器 / 桌面复制失效） */
  rebuilds?: number
}

/** 媒体链路类型：直连（STUN 打洞成功）或中继（TURN）。 */
export type TransportPath = 'direct' | 'relay' | 'unknown'

export interface TransportStats {
  rttMs: number
  jitterMs: number
  lostPercent: number
  path: TransportPath
}

/** 共享端眼里的一个观众。 */
export interface HostViewer {
  id: string
  name: string
  since: number
  state: 'connecting' | 'watching'
  bitrateKbps: number
  rttMs: number | null
  limitation: string
  path: TransportPath
}

export type HostPhase = 'idle' | 'starting' | 'live' | 'ending' | 'ended' | 'error'

export interface HostState {
  phase: HostPhase
  paused: boolean
  session: ShareSessionInfo | null
  source: ShareCaptureSource | null
  stream: MediaStream | null
  stats: ShareCaptureStats | null
  encode: ShareEncodeStats | null
  viewers: HostViewer[]
  /** 系统音频失败原因；画面照常 */
  audioError: string | null
  failure: ShareFailure | null
}

export type ViewerStage = 'idle' | 'joining' | 'waiting' | 'playing' | 'paused' | 'ended' | 'error'

export interface ViewerState {
  stage: ViewerStage
  sid: string | null
  hostId: string | null
  hostName: string
  stream: MediaStream | null
  transport: TransportStats | null
  /** 本机静音（只影响自己） */
  audioMuted: boolean
  /** 自动播放被拦截，需要用户点一下 */
  needsPlay: boolean
  /** 本机暂停画面（只影响自己） */
  localPaused: boolean
  /** 已重连次数，界面上提示「正在重新连接（2/3）」 */
  retries: number
  failure: ShareFailure | null
}

export type NoticeTone = 'off' | 'busy' | 'live' | 'warn' | 'bad'

export interface ShareNotice {
  tone: NoticeTone
  text: string
  at: number
}

export type ShareAction =
  | 'capture'
  | 'source'
  | 'sourceAudio'
  | 'quality'
  | 'link'
  | 'session'
  | 'transport'

export interface ShareFailure {
  /** 稳定代码：`capture/not-readable`、`session/full`… */
  code: string
  message: string
  /** 排障清单 */
  checks: string[]
  tone: 'warn' | 'bad'
  /** 用户主动取消（取消选源、拒绝授权、主动离开）：回到 idle，不算故障 */
  cancelled: boolean
}

export interface ShareState {
  /** TeamSpeak 服务端控制面（无论当前用哪个提供方都持续跟踪） */
  link: LinkStatus
  /** 当前实际使用的控制面 */
  provider: ShareProvider
  host: HostState
  viewer: ViewerState
  /** 当前控制面房间的成员（含自己） */
  peers: LinkPeer[]
  /** 房间内其他人的共享 */
  remote: ShareSessionInfo[]
  sources: ShareCaptureSource[]
  /** 可共享的窗口（WGC）；只在切到「窗口」时枚举，避免无谓的窗口遍历 */
  windows: ShareCaptureSource[]
  /** 控制面日志（脱敏后） */
  logs: string[]
}

export interface StartShareOptions {
  /** 带宽不足时牺牲什么；默认均衡 */
  degradation?: 'balanced' | 'resolution' | 'framerate'
}

export interface SwitchSourceOptions {
  /** 只换声音时保留画面，不重启采集 */
  audioOnly?: boolean
}
