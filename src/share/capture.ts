// 原生采集：WebView2 的 getDisplayMedia（WGC 内核）直接给出 MediaStreamTrack。
//
// 为什么换掉原来的 Rust WGC → CPU 读回 → JPEG → Tauri IPC → JS 解码 → 再编码：
// 那条链路有**两次有损压缩 + 两次跨进程搬运**，实测 30fps 就是天花板，
// 单帧编码还要 12ms。原生路径实测 1920×1200 单帧编码 6.43ms、0 次降分辨率。
//
// 这里只做三件事：
// 1. 按画质档位给出采集约束；
// 2. 把轨道包装成领域里的「来源」信息（名称/尺寸/类型）；
// 3. 监听用户从浏览器浮条点「停止共享」——那会直接 ended，必须收尾整个会话。
//
// 分辨率与帧率**不在采集侧限制**：一律按源原生尺寸与刷新率采集，
// 由发送端的 scaleResolutionDownBy / maxFramerate 控制。这样共享中改画质
// 不需要重新采集（也就不会弹第二次选择器）。

import type { ShareCaptureSource, ShareQuality } from './types'

/** 浏览器浮条上的「停止共享」被点击时触发。 */
export type CaptureEndedHandler = () => void

export interface NativeCapture {
  stream: MediaStream
  track: MediaStreamTrack
  source: ShareCaptureSource
  /** 轨道结束时自动解绑；返回后不再回调。 */
  dispose: () => void
}

export interface CaptureHint {
  /** 预选浏览器选择器里的页签；只是提示，用户仍可改。 */
  surface?: 'monitor' | 'window'
  /** 是否连系统声音一起采集（Windows 上 Chromium 支持）。 */
  systemAudio?: boolean
}

/** 轨道 label 常常是英文（"Entire Screen"），给中文界面一个可读的兜底。 */
function readableName(track: MediaStreamTrack, surface: string | undefined): string {
  const label = (track.label || '').trim()
  // 少数实现不填 label，而是把 deviceId（长 base64）塞进来，这种串不能直接给人看。
  const opaque = label.length > 40 || label === track.getSettings().deviceId
  if (label && !opaque) return label.slice(0, 80)
  return surface === 'window' ? '应用窗口' : '整个屏幕'
}

export function isNativeCaptureSupported(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function'
}

/**
 * 发起原生采集。
 *
 * 约束只写 `ideal`，不写 `exact`：写 exact 时 Chromium 找不到完全匹配的源会直接
 * 抛 OverconstrainedError，而屏幕共享的源尺寸由用户显示器决定，我们无从预知。
 */
export async function startNativeCapture(
  quality: ShareQuality,
  hint: CaptureHint = {},
): Promise<NativeCapture> {
  if (!isNativeCaptureSupported()) {
    throw new Error('capture/unavailable|当前 WebView2 不支持原生屏幕采集')
  }

  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: {
      // 帧率取档位与 60 的较大者：采集侧不设限流，降帧交给发送端 maxFramerate，
      // 这样共享中调帧率不需要重新采集。120Hz 显示器按 120 采。
      frameRate: { ideal: Math.max(60, quality.frameRate) },
      // `cursor` / `displaySurface` 是屏幕采集专用约束，标准 lib 里没有声明。
      ...({ cursor: 'always', ...(hint.surface ? { displaySurface: hint.surface } : {}) } as MediaTrackConstraints),
    } as MediaTrackConstraints,
    audio: Boolean(hint.systemAudio),
  })

  const track = stream.getVideoTracks()[0]
  if (!track) {
    stream.getTracks().forEach((item) => item.stop())
    throw new Error('capture/no-source|没有拿到可用的画面轨道')
  }

  const settings = track.getSettings()
  const surface = settings.displaySurface
  const source: ShareCaptureSource = {
    id: settings.deviceId || `native:${Date.now().toString(36)}`,
    name: readableName(track, surface),
    kind: surface === 'window' ? 'window' : 'monitor',
    width: settings.width ?? 0,
    height: settings.height ?? 0,
    primary: false,
  }

  return {
    stream,
    track,
    source,
    dispose: () => {
      track.onended = null
      track.stop()
      stream.getAudioTracks().forEach((item) => item.stop())
    },
  }
}

/**
 * 绑定「用户从浏览器浮条停止共享」。
 *
 * 这是原生采集独有的失败路径：Rust 采集时是我们自己停，浏览器浮条按停止会直接
 * 让轨道 ended，不处理的话共享者界面会一直停在「正在共享」而观众看到黑屏。
 */
export function onCaptureEnded(track: MediaStreamTrack, handler: CaptureEndedHandler): () => void {
  track.onended = () => handler()
  return () => {
    track.onended = null
  }
}

/** 采集轨道的实时参数（用于诊断面板与状态栏）。 */
export function readTrackSettings(track: MediaStreamTrack): {
  width: number
  height: number
  fps: number
  surface: string
  ended: boolean
} {
  const settings = track.getSettings()
  return {
    width: settings.width ?? 0,
    height: settings.height ?? 0,
    fps: settings.frameRate ?? 0,
    surface: settings.displaySurface ?? 'unknown',
    ended: track.readyState === 'ended',
  }
}
