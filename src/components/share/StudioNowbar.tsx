import {
  ArrowRight,
  Eye,
  MonitorUp,
  ShieldCheck,
  Volume2,
  VolumeX,
} from 'lucide-react'
import type { ShareConfig } from '../../share/config'
import { limitationText } from '../../share/encode'
import { resolutionLabel, screenBitrate } from '../../share/quality'
import { pathLabel, viewerStatus } from '../../share/status'
import type {
  HostState,
  LinkStatus,
  ShareSessionInfo,
  ViewerState,
} from '../../share/types'
import type { ShareMode } from './StudioHeader'

/**
 * 舞台下方的一条信息带。
 *
 * 始终用真实状态回答「现在播的是什么、质量如何、怎么开始」：
 * 共享中显示实测编码结果，观看中显示链路，待机时是一句很短的三步提示。
 */
export function StudioNowbar({
  host,
  viewer,
  mode,
  config,
  link,
  viewerSession,
  inRoom,
  remoteCount,
}: {
  host: HostState
  viewer: ViewerState
  mode: ShareMode
  config: ShareConfig
  link: LinkStatus
  viewerSession: ShareSessionInfo | null
  inRoom: boolean
  remoteCount: number
}) {
  const hostLive = host.phase === 'live' || host.phase === 'starting'
  const viewing = viewer.stage !== 'idle'

  if (hostLive) {
    const encode = host.encode
    const capMbps =
      screenBitrate(
        config.quality,
        host.stats?.fps ?? 0,
        host.stats?.width ?? 0,
        host.stats?.height ?? 0,
      ) / 1_000_000
    const limitation =
      encode && encode.limitation !== 'none'
        ? limitationText(
            encode.limitation,
            encode.bitrateKbps,
            capMbps,
            encode.availableKbps,
            encode.resolutionChanges,
          )
        : ''
    const sourceKind =
      host.source?.kind === 'window' || host.session?.sourceKind === 'window' ? '窗口' : '屏幕'
    const audio = host.audioError
      ? '系统声音不可用'
      : (host.session?.hasAudio ?? config.quality.systemAudio)
        ? '含系统声音'
        : '仅画面'
    const sourceName =
      host.source?.name ||
      host.session?.sourceName ||
      (host.phase === 'starting' ? '正在准备画面' : '共享画面')
    const liveTitle =
      host.phase === 'starting'
        ? '正在准备画面'
        : host.paused
          ? '共享已暂停'
          : '本地预览'
    return (
      <div className="sr-nowbar is-host">
        <div className="sr-now-lead">
          <span className="sr-now-icon" aria-hidden="true">
            <MonitorUp size={17} strokeWidth={1.9} />
          </span>
          <div className="sr-now-copy">
            <div className="sr-now-title">
              <b title={sourceName}>{sourceName}</b>
              <span className={`sr-now-badge${host.paused ? ' is-warn' : ''}`}>
                {liveTitle}
              </span>
            </div>
            <p>
              {sourceKind} · {audio}
              {limitation ? ` · ${limitation}` : ''}
            </p>
          </div>
        </div>
        <div className="sr-metrics">
          <span className="sr-metric">
            <small>编码画面</small>
            <b>
              {encode && encode.width > 0
                ? `${encode.width}×${encode.height} · ${encode.fps} fps`
                : '等待首帧'}
            </b>
          </span>
          <span className="sr-metric">
            <small>实时码率</small>
            <b>
              {encode && encode.bitrateKbps > 0
                ? `${(encode.bitrateKbps / 1000).toFixed(1)} Mbps`
                : '—'}
            </b>
          </span>
          <span className="sr-metric">
            <small>观众</small>
            <b>{host.viewers.length} 人</b>
          </span>
        </div>
      </div>
    )
  }

  if (viewing) {
    const session = viewerSession
    const sourceName = session?.sourceName || session?.name || ''
    const audio = session ? (session.hasAudio ? '含声音' : '仅画面') : ''
    const quality = session
      ? `${resolutionLabel(session.quality.resolution)} · ${session.quality.frameRate} fps`
      : viewer.stage === 'joining'
        ? '正在连接'
        : '等待画面'
    const muted = viewer.audioMuted
    const hasAudio = session?.hasAudio === true
    return (
      <div className="sr-nowbar is-viewer">
        <div className="sr-now-lead">
          <span className="sr-now-icon" aria-hidden="true">
            <Eye size={17} strokeWidth={1.9} />
          </span>
          <div className="sr-now-copy">
            <div className="sr-now-title">
              <b>{viewer.hostName ? `${viewer.hostName} 的共享` : '共享画面'}</b>
              <span className="sr-now-badge">{viewerStatus(viewer).label}</span>
            </div>
            <p>
              {[sourceName, audio].filter(Boolean).join(' · ') || '共享信息会随画面一起到达'}
            </p>
          </div>
        </div>
        <div className="sr-metrics">
          <span className="sr-metric">
            <small>画面规格</small>
            <b>{quality}</b>
          </span>
          <span className="sr-metric">
            <small>声音</small>
            <b>
              {!session ? (
                '—'
              ) : !hasAudio ? (
                <>
                  <VolumeX size={12} /> 无共享声音
                </>
              ) : muted ? (
                <>
                  <VolumeX size={12} /> 本机已静音
                </>
              ) : (
                <>
                  <Volume2 size={12} /> 开启
                </>
              )}
            </b>
          </span>
          {viewer.transport ? (
            <>
              <span className="sr-metric">
                <small>链路</small>
                <b>{pathLabel(viewer.transport.path)}</b>
              </span>
              <span className="sr-metric is-optional">
                <small>延迟</small>
                <b>{viewer.transport.rttMs} ms</b>
              </span>
            </>
          ) : (
            <span className="sr-metric">
              <small>链路</small>
              <b>正在建立</b>
            </span>
          )}
        </div>
      </div>
    )
  }

  const steps =
    mode === 'host'
      ? ['选好画质与声音', '系统选源并开播', '好友用邀请码入场']
      : ['粘贴邀请码', '进房选一路画面', '本地舒适观看']

  return (
    <div className="sr-nowbar is-idle">
      <ol className="sr-flow" aria-label={mode === 'host' ? '共享流程' : '观看流程'}>
        {steps.map((step, index) => (
          <li key={step}>
            <i>{String(index + 1).padStart(2, '0')}</i>
            <span>{step}</span>
            {index < steps.length - 1 && (
              <ArrowRight size={12} strokeWidth={2} aria-hidden="true" />
            )}
          </li>
        ))}
      </ol>
      {mode === 'host' ? (
        <div className="sr-now-tags">
          <span className="sr-now-tag">{resolutionLabel(config.quality.resolution)}</span>
          <span className="sr-now-tag">{config.quality.frameRate} fps</span>
          <span className="sr-now-tag">
            {config.quality.systemAudio ? (
              <Volume2 size={12} strokeWidth={2} />
            ) : (
              <VolumeX size={12} strokeWidth={2} />
            )}
            {config.quality.systemAudio ? '含系统声音' : '仅画面'}
          </span>
        </div>
      ) : inRoom ? (
        <div className="sr-now-tags">
          <span className="sr-now-tag">房间 {link.room || '—'}</span>
          <span className="sr-now-tag">{remoteCount} 路共享</span>
        </div>
      ) : (
        <div className="sr-now-tags">
          <span className="sr-now-tag">
            <ShieldCheck size={12} strokeWidth={2} />
            P2P 直连优先
          </span>
        </div>
      )}
    </div>
  )
}
