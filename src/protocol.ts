import { invoke } from '@tauri-apps/api/core'

export interface ChannelDto {
  id: string
  parentId: string
  name: string
  description: string
  order: number
  password: boolean
  maxClients: number | null
  codec: number | null
  bitrate: number
  iconId: number | null
}

export interface ClientDto {
  id: string
  clid: number
  name: string
  avatarHash: string | null
  channelId: string
  serverGroups: string[]
  micMuted: boolean
  outputMuted: boolean
  away: boolean
  awayMessage: string | null
  channelCommander: boolean
  clientType: number
  isSelf: boolean
}

export interface GroupDto {
  id: string
  name: string
  kind: 'server' | 'channel'
  iconId: number | null
  order: number
}

export interface SnapshotDto {
  channels: ChannelDto[]
  clients: ClientDto[]
  groups: GroupDto[]
  selfClid: number
  truncated: boolean
}

export interface ConnectResultDto {
  selfClid: number
  snapshot: SnapshotDto
}

export interface ClientDetailsDto {
  clid: number
  description: string | null
  avatarHash: string | null
  platform: string | null
  version: string | null
  databaseId: string | null
  channelGroupId: string | null
  channelGroupName: string | null
  uid: string | null
}

export interface FileDto {
  name: string
  size: string
  datetime: string
  directory: boolean
}

export interface StatsDto {
  ping: number
  packetLoss: number
  bandwidthSent: number
  bandwidthReceived: number
}

export interface ServerInfoDto {
  name: string
  platform: string
  version: string
  maxClients: number
  onlineClients: number
  uptime: number
  iconId?: number | null
}

export interface AppInfoDto {
  version: string
  dataDir: string
}

/** 安装器写入 %APPDATA%\gg.rayspeak.app\install.json 的默认配置 */
export interface InstallConfigDto {
  version?: string
  installedAt?: number
  installDir?: string
  server?: string
  nickname?: string
  audio?: {
    denoise?: string
    inputMode?: string
    inputVolume?: number
    outputVolume?: number
  }
  share?: {
    provider?: string
    signalPort?: number
    quality?: {
      resolution?: number
      frameRate?: number
      bitrateMbps?: number
      systemAudio?: boolean
    }
  }
}

export interface MessageEvent {
  invokerClid: number
  invokerUid: string
  invokerName: string
  message: string
  targetMode: number
  targetId: string
  invokerGroups: string[]
}

export interface PokeEvent {
  invokerClid: number
  invokerUid: string
  invokerName: string
  message: string
}

export interface VoiceEvent {
  packetId: number
  clientId: number
  codec: number
  data: string
}

export interface NativeAudioClientConfig {
  clid: number
  volume: number
  muted: boolean
}

export interface AudioConfig {
  micEnabled: boolean
  inputDevice: string | null
  inputVolume: number
  inputMuted: boolean
  inputMode: 'vad' | 'ptt' | 'open'
  vadThreshold: number
  voiceHoldMs: number
  musicMode: boolean
  bitrate: number
  frameSize: number
  stereo: boolean
  highPass: boolean
  denoise: 'off' | 'rnnoise' | 'dfn'
  /** 0..1 干湿比 */
  denoiseMix: number
  /** DFN 最大衰减（dB），100 = 不限制 */
  dfnAttenDb: number
  dfnPostFilter: boolean
}

export interface NativeAudioClientStats {
  clid: number
  jitterMs: number
  lossPct: number
  concealed: number
}

export interface AudioStats {
  micActive: boolean
  micDevice: string | null
  micRate: number
  micLevelDb: number
  micGate: boolean
  micFrames: number
  micOverruns: number
  denoise: string
  error: string | null
}

export interface AudioDeviceDto {
  id: string
  name: string
  isDefault: boolean
}

export interface VolcStatusDto {
  compiled: boolean
  dllLoaded: boolean
  appId: boolean
  error: string | null
}

export interface AudioStatusDto {
  error: string | null
  volc: VolcStatusDto
}

/** 可共享的应用音频目标：某个应用会话，或整个系统（pid = null）。 */
export interface AppShareTargetDto {
  pid: number
  name: string
  exe: string
  /** 会话此刻是否在出声；false = 会话还在但暂停了 */
  playing: boolean
}

export interface AppShareStatusDto {
  running: boolean
  name: string
  pid: number | null
  volume: number
  levelDb: number
  frames: number
  underruns: number
  idleMs: number
  codec: number
  /** 每帧处理耗时（混音 + 编码，毫秒，近 1 秒均值；上限 20） */
  tickMs: number
  /** 应用音频缓冲深度（毫秒） */
  bufferedMs: number
  error: string | null
  hint: string | null
}

/** 房间成员：`id` 由信令服务分配，只在本次会话内有效。 */
export interface SharePeerDto {
  id: string
  name: string
  role: string
  me: boolean
}

/** 信令状态：只表示「能不能收发信令」，不代表媒体已连通。 */
export interface ShareSignalStatusDto {
  role: string
  phase: string
  room: string
  selfId: string
  hostId: string
  peers: SharePeerDto[]
  url: string
  port: number
  lanIp: string
  error: string | null
}

export interface ShareSignalStartDto {
  role: 'host' | 'viewer'
  room: string
  name: string
  pin?: string | null
  url?: string | null
  port?: number | null
}

export const isTauri =
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

export const protocol = {
  connect: (nickname: string, password: string, timeout?: number) =>
    invoke<ConnectResultDto>('connect_server', { nickname, password, timeout: timeout ?? null }),
  disconnect: () => invoke<void>('disconnect_server'),
  getIdentity: () => invoke<string>('get_identity_string'),
  exportIdentity: (destination: string) =>
    invoke<void>('export_identity', { destination }),
  getSnapshot: () => invoke<SnapshotDto>('get_snapshot'),
  refreshDirectory: () => invoke<SnapshotDto>('refresh_directory'),
  takeDeepLink: () => invoke<string | null>('take_deep_link'),
  joinChannel: (channelId: string, password?: string) =>
    invoke<void>('join_channel', { channelId, password: password ?? null }),
  sendChannelMessage: (channelId: string, message: string) =>
    invoke<void>('send_channel_message', { channelId, message }),
  sendPrivateMessage: (targetClid: number, message: string) =>
    invoke<void>('send_private_message', { targetClid, message }),
  sendServerMessage: (message: string) =>
    invoke<void>('send_server_message', { message }),
  pokeClient: (targetClid: number, message: string) =>
    invoke<void>('poke_client', { targetClid, message }),
  moveClient: (targetClid: number, channelId: string) =>
    invoke<void>('move_client', { targetClid, channelId }),
  kickClient: (targetClid: number, reason?: string) =>
    invoke<void>('kick_client', { targetClid, reason: reason ?? null }),
  banClient: (targetClid: number, seconds?: number, reason?: string) =>
    invoke<void>('ban_client', { targetClid, seconds: seconds ?? null, reason: reason ?? null }),
  createChannel: (payload: {
    name: string
    description: string
    parentId?: string | null
    maxClients: number
    codec: string
    bitrate: number
    password?: string | null
  }) => invoke<string>('create_channel', payload),
  editChannel: (payload: {
    channelId: string
    name: string
    description: string
    parentId?: string | null
    maxClients: number
    codec: string
    bitrate: number
    password?: string | null
  }) => invoke<void>('edit_channel', payload),
  deleteChannel: (channelId: string) => invoke<void>('delete_channel', { channelId }),
  updateSelf: (nickname?: string | null, description?: string | null) =>
    invoke<void>('update_self', { nickname: nickname ?? null, description: description ?? null }),
  getClientDetails: (clid: number) =>
    invoke<ClientDetailsDto>('get_client_details', { clid }),
  getMyPermissions: () => invoke<string[]>('get_my_permissions'),
  getStats: () => invoke<StatsDto>('get_stats'),
  getServerInfo: () => invoke<ServerInfoDto>('get_server_info'),
  getAppInfo: () => invoke<AppInfoDto>('get_app_info'),
  getInstallConfig: () => invoke<InstallConfigDto | null>('get_install_config'),
  openDataDir: () => invoke<void>('open_data_dir'),
  listFiles: (channelId: string) => invoke<FileDto[]>('list_files', { channelId }),
  uploadFile: (channelId: string, localPath: string) =>
    invoke<void>('upload_file', { channelId, localPath }),
  downloadFile: (channelId: string, fileName: string, destination: string) =>
    invoke<void>('download_file', { channelId, fileName, destination }),
  deleteFile: (channelId: string, fileName: string) =>
    invoke<void>('delete_file', { channelId, fileName }),
  fetchChannelIcon: (iconId: number) =>
    invoke<string>('fetch_channel_icon', { iconId }),
  fetchClientAvatar: (uid: string, avatarHash: string) =>
    invoke<string>('fetch_client_avatar', { uid, avatarHash }),
  uploadAvatar: (data: string) => invoke<string>('upload_avatar', { data }),
  deleteAvatar: () => invoke<void>('delete_avatar'),
  setVoiceEnabled: (enabled: boolean) => invoke<void>('set_voice_enabled', { enabled }),
  applyAudioConfig: (config: AudioConfig) =>
    invoke<void>('apply_audio_config', { config }),
  audioListDevices: () => invoke<AudioDeviceDto[]>('audio_list_devices'),
  audioStatus: () => invoke<AudioStatusDto>('audio_status'),
  audioSetPtt: (active: boolean) => invoke<void>('audio_set_ptt', { active }),
  audioSetMonitor: (active: boolean) => invoke<void>('audio_set_monitor', { active }),
  audioStats: () => invoke<AudioStats>('audio_stats'),
  /** 只返回当前正在出声的应用（默认播放设备上的音频会话）。 */
  appShareTargets: () => invoke<AppShareTargetDto[]>('app_share_targets'),
  /** pid = null 表示整个系统（排除 RaySpeak 自身输出）。 */
  appShareStart: (pid: number | null, name: string) =>
    invoke<void>('app_share_start', { pid, name }),
  appShareStop: () => invoke<void>('app_share_stop'),
  appShareSetVolume: (volume: number) =>
    invoke<void>('app_share_set_volume', { volume }),
  appShareStatus: () => invoke<AppShareStatusDto>('app_share_status'),
  probeMicDevices: () => invoke<string>('probe_mic_devices'),
  sendVoiceData: (data: string, codec: number) =>
    invoke<void>('send_voice_data', { data, codec }),
  setAudioState: (inputMuted: boolean, outputMuted: boolean) =>
    invoke<void>('set_audio_state', { inputMuted, outputMuted }),
  setAway: (away: boolean, message?: string | null) =>
    invoke<void>('set_away', { away, message: message ?? null }),
  sendPluginCommand: (name: string, data: string, target: number, targetId?: number) =>
    invoke<void>('send_plugin_command_backend', {
      name,
      data,
      target,
      targetId: targetId ?? null,
    }),
  /** 已脱敏的共享诊断日志（服务器地址会被替换） */
  shareLogs: () => invoke<string[]>('share_logs'),
  /** 开房间：房主监听端口，观众连对端地址 */
  shareSignalStart: (options: ShareSignalStartDto) =>
    invoke<ShareSignalStatusDto>('share_signal_start', {
      role: options.role,
      room: options.room,
      name: options.name,
      pin: options.pin ?? null,
      url: options.url ?? null,
      port: options.port ?? null,
    }),
  /** 送出一条信令：`to='*'` 房间广播，否则单播 */
  shareSignalSend: (to: string, data: string) =>
    invoke<void>('share_signal_send', { to, data }),
  shareSignalStatus: () => invoke<ShareSignalStatusDto>('share_signal_status'),
  shareSignalStop: () => invoke<void>('share_signal_stop'),
  // ---------- 媒体面（Rust：DXGI 采集 + NVENC 硬编 + webrtc-rs 发送） ----------
  /** 启动采集与编码链路；返回真实分辨率、编码路径与 profile-level-id */
  shareMediaStart: (options: ShareMediaStartDto) =>
    invoke<ShareMediaInfoDto>('share_media_start', { options }),
  shareMediaStop: () => invoke<void>('share_media_stop'),
  /** 列出可采集的显示器 */
  shareMediaOutputs: () => invoke<ShareMediaOutputDto[]>('share_media_outputs'),
  /** 列出可采集的窗口 */
  shareMediaWindows: () => invoke<ShareMediaWindowDto[]>('share_media_windows'),
  /** 共享中改画质：码率 / 帧率 / 分辨率档位都立刻生效，观众不用重连 */
  shareMediaReconfigure: (options: ShareMediaReconfigureDto) =>
    invoke<ShareMediaInfoDto>('share_media_reconfigure', { options }),
  /** 为某个观众建连接并返回完整 offer SDP（已等 ICE 收集完成） */
  shareMediaOffer: (viewer: string) => invoke<string>('share_media_offer', { viewer }),
  shareMediaAnswer: (viewer: string, sdp: string) =>
    invoke<void>('share_media_answer', { viewer, sdp }),
  shareMediaIce: (viewer: string, candidate: unknown) =>
    invoke<void>('share_media_ice', { viewer, candidate }),
  shareMediaClose: (viewer: string) => invoke<void>('share_media_close', { viewer }),
  shareMediaStats: () => invoke<ShareMediaStatsDto>('share_media_stats'),
  shareMediaSetBitrate: (bitrate: number) => invoke<void>('share_media_set_bitrate', { bitrate }),
  shareMediaPause: (paused: boolean) => invoke<void>('share_media_pause', { paused }),
  shareMediaRequestKeyframe: () => invoke<void>('share_media_request_keyframe'),

  shareAudioStart: () => invoke<{ sampleRate: number; channels: number }>('share_audio_start'),
  shareAudioRead: (maxFrames: number) =>
    invoke<ArrayBuffer>('share_audio_read', { maxFrames }),
  shareAudioStop: () => invoke<void>('share_audio_stop'),
}

export async function listenEvent<T>(
  event: string,
  handler: (payload: T) => void,
): Promise<() => void> {
  if (!isTauri) return () => {}
  const { listen } = await import('@tauri-apps/api/event')
  return listen<T>(event, (message) => handler(message.payload))
}

export async function openLocalFile(): Promise<string | null> {
  if (!isTauri) return null
  const { open } = await import('@tauri-apps/plugin-dialog')
  const picked = await open({ multiple: false, directory: false })
  return typeof picked === 'string' ? picked : null
}

export async function pickSavePath(defaultName: string): Promise<string | null> {
  if (!isTauri) return null
  const { save } = await import('@tauri-apps/plugin-dialog')
  return (await save({ defaultPath: defaultName })) ?? null
}

export function errorText(error: unknown): string {
  if (typeof error === 'string') return error
  if (error instanceof Error) return error.message
  return '操作失败，请稍后重试'
}

// ---------- 媒体面 DTO ----------

export interface ShareMediaIceServerDto {
  urls: string[]
  username?: string
  credential?: string
}

export interface ShareMediaStartDto {
  fps?: number
  /** 单个观众的目标码率（bps） */
  bitrate?: number
  /** 采集哪个显示器；省略 = 第一个已连接桌面的 */
  output?: number
  /** 采集某个窗口（HWND，十进制字符串）；给了就忽略 `output` */
  window?: string
  /** 目标短边（像素）；0 或省略 = 原画 */
  resolution?: number
  /** 是否带系统声音 */
  audio?: boolean
  /** 上行总预算（bps），多观众时按人数平分 */
  uplinkCap?: number
  iceServers?: ShareMediaIceServerDto[]
}

export interface ShareMediaReconfigureDto {
  fps?: number
  bitrate?: number
  /** 目标短边（像素）；0 = 原画 */
  resolution?: number
  /** 换一块显示器采集（DXGI 输出序号） */
  output?: number
  /** 换成某个窗口采集（HWND，十进制字符串）；给了就忽略 `output` */
  window?: string
}

export interface ShareMediaOutputDto {
  index: number
  name: string
  width: number
  height: number
  attachedToDesktop: boolean
  adapterIndex: number
}

export interface ShareMediaWindowDto {
  /** HWND，十进制字符串（指针宽度，JSON 数字会丢精度） */
  hwnd: string
  title: string
  processId: number
  processName: string
  width: number
  height: number
}

export interface ShareMediaInfoDto {
  /** 采集尺寸（显示器原生尺寸，或窗口尺寸） */
  width: number
  height: number
  /** 编码尺寸；选了降分辨率档位时小于采集尺寸 */
  encodeWidth: number
  encodeHeight: number
  fps: number
  bitrate: number
  /** `zero-copy` 或 `cpu-bridge` */
  path: string
  pathDesc: string
  profileLevelId: string
  profile: string
  level: string
  driverVersion: string
  hasAudio: boolean
  /** `monitor` 或 `window` */
  sourceKind: string
}

export type ShareMediaViewerState = 'connecting' | 'watching' | 'failed' | 'closed'

export interface ShareMediaViewerDto {
  id: string
  state: ShareMediaViewerState
  framesSent: number
  bytesSent: number
  audioPacketsSent: number
  bitrateMbps: number
}

export interface ShareMediaSnapshotDto {
  frames: number
  fps: number
  bitrateMbps: number
  keyframes: number
  encodeMs: number
  transferMs: number
  timeouts: number
  /** 采集链路重建次数（切画质档位 / 分辨率变化后恢复） */
  rebuilds: number
}

export interface ShareMediaStatsDto {
  running: boolean
  info: ShareMediaInfoDto | null
  capture: ShareMediaSnapshotDto
  viewers: ShareMediaViewerDto[]
  effectiveBitrate: number
  baseBitrate: number
  uplinkCap: number
}
