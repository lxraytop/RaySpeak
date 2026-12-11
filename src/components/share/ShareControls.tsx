import {
  Eye,
  EyeOff,
  Maximize2,
  Minimize2,
  Monitor,
  Pause,
  Play,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { resolutionLabel, screenBitrate } from '../../share/quality'
import type { HostState, ShareQuality, ViewerState } from '../../share/types'

/**
 * 共享工具栏（Piik 的 HostShareControls）。
 *
 * 共享者：暂停 / 全屏 / 停止；观看者：声音 / 本机暂停 / 全屏 / 停止观看。
 * 按钮状态与 phase 绑定：starting 时全部禁用，pause 是 live 上的开关。
 *
 * 刻意**没有**「切换来源」和「画质」：采集粒度是显示器，画质与显示器都在左侧面板里，
 * 放一个点了只会报「不支持」的按钮比不放更糟。
 */
export function ShareControls({
  host,
  viewer,
  quality,
  fullscreen,
  onPause,
  onResume,
  onStop,
  onStopWatching,
  onToggleAudio,
  onTogglePause,
  onToggleFullscreen,
}: {
  host: HostState
  viewer: ViewerState
  quality: ShareQuality
  fullscreen: boolean
  onPause: () => void
  onResume: () => void
  onStop: () => void
  onStopWatching: () => void
  onToggleAudio: () => void
  onTogglePause: () => void
  onToggleFullscreen: () => void
}) {
  const starting = host.phase === 'starting'
  const live = host.phase === 'live'

  if (viewer.stage !== 'idle') {
    return (
      <div className="share-toolbar">
        <div className="share-toolbar-info">
          <Eye size={15} strokeWidth={1.9} />
          <div>
            <b>{viewer.hostName || '成员'} 的共享</b>
            <span>
              {viewer.stage === 'joining'
                ? '正在连接'
                : viewer.needsPlay
                  ? '等待点击播放'
                  : viewer.localPaused
                    ? '本机已暂停'
                    : '正在观看'}
            </span>
          </div>
        </div>
        <span className="share-toolbar-divider" />
        <button className="ghost-btn" onClick={onToggleAudio} title={viewer.audioMuted ? '取消静音' : '静音共享声音'}>
          {viewer.audioMuted ? <VolumeX size={13} /> : <Volume2 size={13} />}
          {viewer.audioMuted ? '已静音' : '声音'}
        </button>
        <button className="ghost-btn" onClick={onTogglePause}>
          {viewer.localPaused ? <Play size={13} /> : <Pause size={13} />}
          {viewer.localPaused ? '继续' : '暂停'}
        </button>
        <button className="ghost-btn" onClick={onToggleFullscreen} title={fullscreen ? '退出全屏（Esc）' : '全屏观看'}>
          {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          {fullscreen ? '退出全屏' : '全屏'}
        </button>
        <button className="ghost-btn danger" onClick={onStopWatching}>
          <EyeOff size={13} /> 停止观看
        </button>
      </div>
    )
  }

  if (live || starting) {
    const bitrate = (screenBitrate(quality) / 1_000_000).toFixed(0)
    return (
      <div className="share-toolbar">
        <div className="share-toolbar-info">
          <Monitor size={15} strokeWidth={1.9} />
          <div>
            <b>{host.source?.name || host.session?.sourceName || '共享中'}</b>
            <span>
              {resolutionLabel(quality.resolution)} · {quality.frameRate}fps · 编码上限 {bitrate} Mbps
              {quality.bitrateMbps ? '' : '（自动）'}
              {host.stats ? ` · ${host.stats.width}×${host.stats.height} · ${host.stats.fps}fps` : ''}
              {' · '}
              {host.viewers.length} 位观众
            </span>
            {host.audioError && <span className="share-audio-error">系统声音不可用：{host.audioError}</span>}
          </div>
        </div>
        <span className="share-toolbar-divider" />
        {live && (
          <button className="ghost-btn" onClick={host.paused ? onResume : onPause}>
            {host.paused ? <Play size={13} /> : <Pause size={13} />}
            {host.paused ? '继续' : '暂停'}
          </button>
        )}
        <button
          className="ghost-btn"
          onClick={onToggleFullscreen}
          title={fullscreen ? '退出全屏（Esc）' : '全屏预览'}
        >
          {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          {fullscreen ? '退出全屏' : '全屏'}
        </button>
        <button className="ghost-btn danger" onClick={onStop}>
          <Square size={13} /> 停止共享
        </button>
      </div>
    )
  }

  return null
}
