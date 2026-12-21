import { Play, MonitorUp, SlidersHorizontal } from 'lucide-react'
import { linkStatus } from '../../share/status'
import type { LinkStatus, ShareProvider } from '../../share/types'

export type ShareMode = 'host' | 'viewer'

/**
 * 页面顶栏：产品身份、角色切换和信令状态。
 *
 * 角色切换在会话进行中不直接生效——先结束当前共享/观看，避免把观众面板
 * 切到正在共享的页面上，出现「两个角色同时在线」的错觉。
 */
export function StudioHeader({
  channelName,
  provider,
  link,
  lanOnly,
  mode,
  hostLive,
  hostPaused,
  viewerActive,
  roleLocked,
  onMode,
  onOpenSettings,
}: {
  channelName: string
  provider: ShareProvider
  link: LinkStatus
  lanOnly: boolean
  mode: ShareMode
  hostLive: boolean
  hostPaused: boolean
  viewerActive: boolean
  roleLocked: boolean
  onMode: (mode: ShareMode) => void
  onOpenSettings: () => void
}) {
  const signal = linkStatus(link, provider)
  const inRoom = link.phase === 'ready' || link.phase === 'listening'
  const scope = inRoom ? (lanOnly ? '仅同一局域网' : '跨网络可用') : '尚未开房'
  const providerName = provider === 'relay' ? '公网中继' : '本机信令'

  return (
    <header className="sr-topbar">
      <div className="sr-brand">
        <span className="sr-brand-mark" aria-hidden="true">
          <MonitorUp size={20} strokeWidth={1.9} />
          <i />
        </span>
        <div className="sr-brand-copy">
          <div className="sr-eyebrow">
            <span>SCREEN ROOM</span>
            <i aria-hidden="true" />
            <span className="sr-channel-name">{channelName}</span>
          </div>
          <h1>共享放映厅</h1>
        </div>
      </div>

      <div className="sr-role-switch" role="tablist" aria-label="切换共享角色">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'host'}
          aria-disabled={roleLocked && mode !== 'host'}
          className={`${mode === 'host' ? 'is-active' : ''}${
            roleLocked && mode !== 'host' ? ' is-locked' : ''
          }`}
          title={
            roleLocked && mode !== 'host'
              ? '当前会话进行中，先结束再切换角色'
              : mode === 'host'
                ? undefined
                : '切换到共享屏幕'
          }
          onClick={() => onMode('host')}
        >
          <MonitorUp size={15} strokeWidth={1.9} />
          <span>共享屏幕</span>
          {hostLive && <i className={`sr-role-live${hostPaused ? ' is-paused' : ''}`} />}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'viewer'}
          aria-disabled={roleLocked && mode !== 'viewer'}
          className={`${mode === 'viewer' ? 'is-active' : ''}${
            roleLocked && mode !== 'viewer' ? ' is-locked' : ''
          }`}
          title={
            roleLocked && mode !== 'viewer'
              ? '当前会话进行中，先结束再切换角色'
              : mode === 'viewer'
                ? undefined
                : '切换到观看好友的共享'
          }
          onClick={() => onMode('viewer')}
        >
          <Play size={13} strokeWidth={2} />
          <span>观看共享</span>
          {viewerActive && <i className="sr-role-live" />}
        </button>
      </div>

      <div className="sr-top-actions">
        <button
          type="button"
          className="sr-signal-pill"
          onClick={onOpenSettings}
          title={`信令：${providerName}；${signal.label}。打开连接与高级设置`}
        >
          <i className={`sr-signal-dot is-${signal.tone}`} aria-hidden="true" />
          <span className="sr-signal-copy">
            <b>{providerName}</b>
            <small>{scope}</small>
          </span>
          <span className="sr-signal-state">{signal.label}</span>
        </button>
        <button
          type="button"
          className="sr-icon-btn"
          title="连接与高级设置"
          aria-label="连接与高级设置"
          onClick={onOpenSettings}
        >
          <SlidersHorizontal size={17} strokeWidth={1.9} />
        </button>
      </div>
    </header>
  )
}
