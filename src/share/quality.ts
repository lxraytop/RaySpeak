// 画质模型：档位、预设与码率估算。
//
// 预设覆盖「原画 / 高清 / 均衡 / 轻量」四档；细调保留分辨率、帧率与码率上限。
// 共享中修改只重下发编码参数（`RTCRtpSender.setParameters`），不必重新采集——
// 原生采集按源尺寸全量抓帧，降分辨率与降帧率都在发送端完成。

import type { ShareQuality } from './types'

/** `0` = 原画：按采集源的原生尺寸发送，不做任何缩放。 */
export const NATIVE_RESOLUTION = 0
export const SHARE_RESOLUTIONS = [NATIVE_RESOLUTION, 720, 1080, 1440, 2160] as const
export const SHARE_FRAME_RATES = [30, 60, 120] as const
export const SHARE_BITRATES = [0, 4, 8, 16, 32, 64] as const

export const DEFAULT_QUALITY: ShareQuality = {
  resolution: NATIVE_RESOLUTION,
  frameRate: 60,
  bitrateMbps: 0,
  systemAudio: false,
}

export interface QualityPreset {
  id: 'native' | 'light' | 'hd' | 'balanced' | 'high-fps'
  name: string
  hint: string
  quality: ShareQuality
}

export const QUALITY_PRESETS: QualityPreset[] = [
  {
    id: 'native',
    name: '原画',
    hint: '按屏幕原生分辨率与刷新率发送，文字最锐利',
    quality: { resolution: NATIVE_RESOLUTION, frameRate: 60, bitrateMbps: 0, systemAudio: false },
  },
  {
    id: 'hd',
    name: '高清',
    hint: '1080p60 · 带宽一般时的稳妥选择',
    quality: { resolution: 1080, frameRate: 60, bitrateMbps: 0, systemAudio: false },
  },
  {
    id: 'balanced',
    name: '均衡',
    hint: '1080p30 · 默认档，文字清楚，上行占用更温和',
    quality: { resolution: 1080, frameRate: 30, bitrateMbps: 0, systemAudio: false },
  },
  {
    id: 'light',
    name: '轻量',
    hint: '720p30 · 上行占用低，网络一般时最稳',
    quality: { resolution: 720, frameRate: 30, bitrateMbps: 0, systemAudio: false },
  },
]

/** 界面展示用的档位名：原画档是 `0`，直接拼 `p` 会显示成「0p」。 */
export function resolutionLabel(resolution: number): string {
  return resolution === NATIVE_RESOLUTION ? '原画' : `${resolution}p`
}

export function matchPreset(quality: ShareQuality): QualityPreset['id'] | null {
  if (quality.bitrateMbps) return null
  const found = QUALITY_PRESETS.find(
    (preset) =>
      preset.quality.resolution === quality.resolution &&
      preset.quality.frameRate === quality.frameRate,
  )
  return found?.id ?? null
}

export function normalizeQuality(value?: Partial<ShareQuality> | null): ShareQuality {
  const resolution =
    SHARE_RESOLUTIONS.find((item) => item === Number(value?.resolution)) ?? NATIVE_RESOLUTION
  const frameRate = SHARE_FRAME_RATES.find((item) => item === Number(value?.frameRate)) ?? 60
  const bitrateMbps = SHARE_BITRATES.find((item) => item === Number(value?.bitrateMbps)) ?? 0
  return { resolution, frameRate, bitrateMbps, systemAudio: Boolean(value?.systemAudio) }
}

/**
 * 发送端缩放系数：把源尺寸缩到目标档位，`1` 表示不缩放。
 *
 * 规则与原先 Rust 侧 `capture_math::output_size` 一致（保持 16:9 上限且绝不放大）：
 * 短边对齐档位，同时长边不超过档位的 16:9 宽度。所以 1920×1200 选 1080p 会得到
 * 1728×1080 而不是被拉伸的 1920×1080。
 */
export function scaleFor(resolution: number, width: number, height: number): number {
  if (resolution === NATIVE_RESOLUTION || width <= 0 || height <= 0) return 1
  const short = Math.min(width, height)
  const long = Math.max(width, height)
  const scale = Math.min(resolution / short, (resolution * 16) / 9 / long, 1)
  return scale >= 1 ? 1 : Math.max(0.1, scale)
}

/**
 * 发送端 `scaleResolutionDownBy` 的合法值（**缩小倍数，必须 >= 1**）。
 *
 * `scaleFor` 返回输出/源比例（如 0.6）；WebRTC 的字段语义正好相反：1 = 原尺寸，
 * 1.67 = 缩到约 60%。直接把比例填进去会被 Chromium 以「must be >= 1.0」拒绝整组参数。
 */
export function downscaleFor(resolution: number, width: number, height: number): number {
  const scale = scaleFor(resolution, width, height)
  return scale >= 1 ? 1 : 1 / Math.max(0.1, scale)
}

/** 编码器实际会处理的像素数（缩放后）。 */
export function encodedPixels(quality: ShareQuality, width: number, height: number): number {
  if (width <= 0 || height <= 0) {
    // 还不知道源尺寸：按 16:9 的档位面积估算。
    const side = quality.resolution === NATIVE_RESOLUTION ? 1200 : quality.resolution
    return Math.round(side * ((side * 16) / 9))
  }
  const scale = scaleFor(quality.resolution, width, height)
  return Math.round(width * scale * height * scale)
}

/**
 * 自动码率（bps）。
 *
 * 按**实际编码像素数**给，而不是按档位名给：1920×1200 介于 1080p 与 1440p 之间，
 * 套 1080p 的表会明显不够。
 *
 * 数值比「视频网站推荐值」高 4~5 倍，因为共享的是**桌面**：满屏 1px 文字、表格线和
 * 小图标，没有运动模糊可以掩盖量化误差。实测教训：1080p 给 12Mbps 时 WebRTC 直接把
 * 编码分辨率从 1728×1080 降到 768×480（观众侧实测），提到 20Mbps 才保住原分辨率。
 * 同局域网千兆上行完全吃得下这点码率。
 */
const MBPS_PER_MEGAPIXEL = 9.6
const MIN_MBPS = 4
const MAX_MBPS = 64

export function screenBitrate(
  quality: ShareQuality,
  measuredFps = 0,
  width = 0,
  height = 0,
): number {
  // **必须返回整数**。JS 的浮点乘法会给出 `10321343.999999998` 这种值，
  // Rust 侧 `bitrate: Option<u32>` 反序列化时直接报
  // `invalid type: floating point …, expected u32`，整个 `share_media_start` 失败，
  // 表现为「capture/failed」——窗口尺寸不是标准分辨率时必现。
  if (quality.bitrateMbps) return Math.round(quality.bitrateMbps * 1_000_000)
  const megapixels = encodedPixels(quality, width, height) / 1_000_000
  const fps = resolveSendFps(quality, measuredFps)
  // 高帧率档多给 50%：同样像素数下每帧能用的码率变少，不加价文字会开始发糊。
  const mbps = megapixels * MBPS_PER_MEGAPIXEL * (fps > 30 ? 1.5 : 1)
  return Math.round(Math.min(MAX_MBPS, Math.max(MIN_MBPS, mbps)) * 1_000_000)
}

/**
 * 发送帧率：不超过用户设置，也不超过采集轨道**实际能交付**的帧率。
 *
 * 原生采集按显示器刷新率交付（60Hz 屏就是 60 帧），所以这里的上限通常就是档位本身。
 * 留 10% 余量是因为采集帧率会抖动，卡着上限会让编码器一直处于欠帧状态。
 */
export function resolveSendFps(quality: ShareQuality, measuredFps = 0): number {
  const wanted = quality.frameRate
  if (measuredFps > 0) {
    return Math.max(15, Math.min(wanted, Math.floor(measuredFps * 0.9)))
  }
  return wanted
}

export type QualityGrade = 'excellent' | 'good' | 'fair' | 'poor' | 'idle'

export interface QualityAdvice {
  grade: QualityGrade
  label: string
  /** 观众实测可用上行（kbps），0 表示还没测到 */
  availableKbps: number
  note: string
}

/**
 * 评估链路，判据是**观众实际看到的画质有没有受损**，不是带宽估计值本身。
 *
 * 为什么不能直接拿 `availableOutgoingBitrate` 跟目标码率比：
 * WebRTC 的带宽估计是「按需爬升」的。实测同一台机器、同一条千兆直连：
 * - 桌面静止时编码器只发 0.6~1.6 Mbps，估计值就停在 5 Mbps 不动；
 * - 画面动起来后 30 秒内从 5 Mbps 爬到 13 Mbps，全程 0 丢包、0 次降分辨率。
 *
 * 也就是说「估计值低于目标」只说明**现在没有那么多内容要发**，不代表链路差。
 * 真正能证明画质受损的只有 `qualityLimitationResolutionChanges > 0`：
 * 编码器确实把画面缩小过，观众才会觉得糊。
 */
export function gradeTransport(
  availableKbps: number,
  quality: ShareQuality,
  resolutionChanges = 0,
  width = 0,
  height = 0,
): QualityAdvice | null {
  if (availableKbps <= 0) return null
  const wanted = screenBitrate(quality, 0, width, height) / 1000

  // 画面从没被缩小过：观众看到的分辨率是完整的，链路就没有吃紧。
  // 这里只给一个稳定结论，不再按「可用/发送」的比值细分 ——
  // 那个比值在阈值附近会每秒来回跳，用户看到的是标签闪烁而不是信息。
  if (resolutionChanges === 0) {
    return {
      grade: 'idle',
      label: '画面完整',
      availableKbps,
      note: '编码器没有降过分辨率，观众看到的是完整画面；带宽估计会随画面变化继续爬升。',
    }
  }

  // 降过分辨率才是真的吃紧，按可用带宽给出降档建议。
  const ratio = availableKbps / Math.max(1, wanted)
  if (ratio >= 0.9) {
    return {
      grade: 'fair',
      label: '接近上限',
      availableKbps,
      note: '可用带宽与目标码率接近，编码器已降过分辨率；卡顿时优先降帧率，文字仍然清楚。',
    }
  }
  return {
    grade: 'poor',
    label: '带宽不足',
    availableKbps,
    note: '链路可用带宽低于目标码率，编码器已自行降分辨率。建议降到 1080p 或 30fps。',
  }
}
