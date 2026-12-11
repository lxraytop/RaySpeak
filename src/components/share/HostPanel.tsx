import { Copy, Link2, Loader2, MonitorUp, Square, Users, X } from 'lucide-react'
import { hostStatus, linkStatus, pathLabel } from '../../share/status'
import type {
  HostState,
  LinkStatus,
  ShareCaptureSource,
  ShareProvider,
  ShareQuality,
  SourceKind,
} from '../../share/types'
import type { ShareConfig } from '../../share/config'
import { ShareSettings } from './ShareSettings'
import { StatusPill } from './StatusPill'

/**
 * 「我要共享」侧栏。
 *
 * 只放共享者真正会用的东西：来源（屏幕/窗口）、画质、开始/停止、邀请码、观众、房间。
 * 信令方式、中继、STUN/TURN、PIN、诊断都在「高级设置」里——它们是「配一次就不动」
 * 的东西，摆在主流程里只会让人不知道该先点哪个。
 */
export function HostPanel({
  host,
  link,
  provider,
  config,
  sources,
  windows,
  kind,
  output,
  windowId,
  windowsLoading,
  busy,
  inviteCode,
  lanOnly,
  canStart,
  disabledHint,
  onStart,
  onStop,
  onCopyInvite,
  onChangeQuality,
  onChangeKind,
  onChangeOutput,
  onChangeWindow,
  onRefreshWindows,
  onLeaveRoom,
}: {
  host: HostState
  link: LinkStatus
  provider: ShareProvider
  config: ShareConfig
  sources: ShareCaptureSource[]
  windows: ShareCaptureSource[]
  kind: SourceKind
  output?: number
  windowId?: string
  windowsLoading?: boolean
  busy: string
  /** 当前邀请码；空串表示还没有可发的码 */
  inviteCode: string
  lanOnly: boolean
  canStart: boolean
  disabledHint?: string
  onStart: () => void
  onStop: () => void
  onCopyInvite: () => void
  onChangeQuality: (quality: ShareQuality) => void
  onChangeKind: (kind: SourceKind) => void
  onChangeOutput: (index: number) => void
  onChangeWindow: (hwnd: string) => void
  onRefreshWindows: () => void
  onLeaveRoom: () => void
}) {
  const live = host.phase === 'live'
  const starting = host.phase === 'starting'
  const inRoom = link.phase === 'ready' || link.phase === 'listening'

  return (
    <>
      <section className="share-card">
        <div className="share-card-title">
          <MonitorUp size={14} strokeWidth={2} />
          共享画面
          <StatusPill status={hostStatus(host)} className="share-card-pill" />
        </div>

        <ShareSettings
          quality={config.quality}
          sources={sources}
          windows={windows}
          kind={kind}
          output={output != null ? `output:${output}` : sources[0]?.id}
          windowId={windowId}
          windowsLoading={windowsLoading}
          disabled={starting}
          onChange={onChangeQuality}
          onChangeKind={onChangeKind}
          onChangeOutput={onChangeOutput}
          onChangeWindow={onChangeWindow}
          onRefreshWindows={onRefreshWindows}
        />

        {live || starting ? (
          <button className="primary-btn danger" disabled={starting} onClick={onStop}>
            {starting ? <Loader2 size={14} className="spin" /> : <Square size={14} />}
            {starting ? '正在开始…' : '停止共享'}
          </button>
        ) : (
          <button className="primary-btn" disabled={!canStart || busy === 'start'} onClick={onStart}>
            {busy === 'start' ? <Loader2 size={14} className="spin" /> : <MonitorUp size={14} />}
            {busy === 'start' ? '正在开始…' : '开始共享'}
          </button>
        )}
        {!canStart && disabledHint && !live && !starting && (
          <p className="share-hint share-hint-warn">{disabledHint}</p>
        )}
      </section>

      <section className="share-card">
        <div className="share-card-title">
          <Link2 size={14} strokeWidth={2} />
          邀请好友
          <span className="share-count">{host.viewers.length} 人在看</span>
        </div>

        {inviteCode ? (
          <>
            <input
              className="share-code"
              readOnly
              value={inviteCode}
              onFocus={(event) => event.currentTarget.select()}
            />
            <div className="share-card-actions">
              <button className="ghost-btn" onClick={onCopyInvite}>
                <Copy size={13} /> 复制邀请码
              </button>
            </div>
            {lanOnly && (
              <p className="share-hint share-hint-warn">
                <b>邀请码里是内网地址，只有同一局域网的朋友能连上。</b>
                外地朋友会卡在「加入房间」。跨网络请到「高级设置」把信令方式切到自建中继。
              </p>
            )}
          </>
        ) : (
          <p className="share-hint">开始共享后这里会自动生成邀请码，发给好友即可观看。</p>
        )}

        {host.viewers.length > 0 && (
          <ul className="share-viewer-list">
            {host.viewers.map((item) => (
              <li key={item.id}>
                <span className="share-peer-dot" />
                <span className="share-peer-name">{item.name}</span>
                <span className="share-peer-meta">
                  {item.state === 'connecting'
                    ? '连接中'
                    : `${pathLabel(item.path)} · ${item.bitrateKbps > 0 ? `${(item.bitrateKbps / 1000).toFixed(1)} Mbps` : '—'}`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="share-card">
        <div className="share-card-title">
          <Users size={14} strokeWidth={2} />
          房间
          <StatusPill status={linkStatus(link, provider)} className="share-card-pill" />
        </div>
        <div className="share-link-grid">
          <div>
            <span>房间号</span>
            <b>{link.room || '—'}</b>
          </div>
          <div>
            <span>
              地址
              {lanOnly && <i className="share-lan-tag">仅局域网</i>}
            </span>
            <b title={link.url || ''}>
              {/* 端口前塞一个零宽空格：窄卡片里优先在「:7980」前换行，而不是把端口数字劈成两半 */}
              {link.url ? link.url.replace(/(:\d+)$/, '\u200B$1') : '开始共享后自动开房'}
            </b>
          </div>
          <div>
            <span>成员</span>
            <b>{link.peers.length}</b>
          </div>
          <div>
            <span>信令</span>
            <b>{provider === 'relay' ? '自建中继' : '本机'}</b>
          </div>
        </div>
        {link.error && <p className="share-error">{link.error}</p>}
        {inRoom && (
          <div className="share-card-actions">
            <button className="ghost-btn" onClick={onLeaveRoom}>
              <X size={13} /> {live ? '停止共享并离开房间' : '离开房间'}
            </button>
          </div>
        )}
      </section>
    </>
  )
}
