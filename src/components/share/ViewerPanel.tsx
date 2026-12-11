import { ClipboardPaste, Eye, EyeOff, Loader2, RefreshCw, Users, X } from 'lucide-react'
import { resolutionLabel } from '../../share/quality'
import { linkStatus, viewerStatus } from '../../share/status'
import type {
  LinkPeer,
  LinkStatus,
  ShareProvider,
  ShareSessionInfo,
  ViewerState,
} from '../../share/types'
import { StatusPill } from './StatusPill'

/**
 * 「我要观看」侧栏。
 *
 * 一条路：粘贴邀请码 → 加入房间 → 列表里点「观看」。
 * 观看结束后回到列表（`share.stopWatching()` 会把 viewer 复位成 idle），
 * 不用再像以前那样卡在「共享已结束」覆盖层里找返回按钮。
 */
export function ViewerPanel({
  viewer,
  link,
  provider,
  remote,
  peers,
  nickname,
  busy,
  inviteCode,
  onInviteCodeChange,
  onJoinByCode,
  onWatch,
  onStopWatching,
  onLeaveRoom,
  onRefresh,
}: {
  viewer: ViewerState
  link: LinkStatus
  provider: ShareProvider
  remote: ShareSessionInfo[]
  /** 房间里的其他成员（不含自己） */
  peers: LinkPeer[]
  nickname: string
  busy: string
  inviteCode: string
  onInviteCodeChange: (value: string) => void
  onJoinByCode: () => void
  onWatch: (session: ShareSessionInfo) => void
  onStopWatching: () => void
  onLeaveRoom: () => void
  onRefresh: () => void
}) {
  const inRoom = link.phase === 'ready' || link.phase === 'listening'
  const joining = link.phase === 'joining' || busy === 'join'
  const watching = viewer.stage !== 'idle'

  return (
    <>
      <section className="share-card">
        <div className="share-card-title">
          <ClipboardPaste size={14} strokeWidth={2} />
          {inRoom ? '已加入房间' : '加入好友的房间'}
          <StatusPill status={linkStatus(link, provider)} className="share-card-pill" />
        </div>

        {inRoom ? (
          <>
            <div className="share-link-grid">
              <div>
                <span>房间号</span>
                <b>{link.room || '—'}</b>
              </div>
              <div>
                <span>房主</span>
                <b>
                  {link.peers.find((peer) => peer.role === 'host' && peer.id !== link.selfId)?.name ||
                    remote.find((session) => session.hostId === link.hostId)?.hostName ||
                    '—'}
                </b>
              </div>
            </div>
            <div className="share-card-actions">
              <button className="ghost-btn" onClick={onRefresh}>
                <RefreshCw size={13} /> 刷新列表
              </button>
              <button className="ghost-btn" onClick={onLeaveRoom}>
                <X size={13} /> 离开房间
              </button>
            </div>
          </>
        ) : (
          <>
            <input
              className="share-join-input"
              value={inviteCode}
              placeholder="粘贴好友发来的邀请码（RS3.…）"
              onChange={(event) => onInviteCodeChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && inviteCode.trim()) onJoinByCode()
              }}
            />
            <button
              className="primary-btn"
              disabled={!inviteCode.trim() || joining}
              onClick={onJoinByCode}
            >
              {joining ? <Loader2 size={14} className="spin" /> : <ClipboardPaste size={14} />}
              {joining ? '正在加入…' : '加入房间'}
            </button>
            <p className="share-hint">
              也可以直接点聊天里的「屏幕共享邀请」卡片，会自动跳到这里并加入。
            </p>
          </>
        )}
        {link.error && <p className="share-error">{link.error}</p>}
      </section>

      {inRoom && (
        <section className="share-card">
          <div className="share-card-title">
            <Eye size={14} strokeWidth={2} />
            可观看的共享
            <span className="share-count">{remote.length}</span>
          </div>
          {remote.length === 0 ? (
            <p className="share-hint">
              房间里还没有人在共享。对方开始共享后，这里会自动出现（也可以点「刷新列表」）。
            </p>
          ) : (
            <ul className="share-shares">
              {remote.map((session) => {
                const mine = viewer.sid === session.sid
                return (
                  <li key={session.sid} className={mine ? 'mine' : ''}>
                    <div>
                      <b>{session.hostName || session.name}</b>
                      <span>
                        {session.sourceName} · {resolutionLabel(session.quality.resolution)} ·{' '}
                        {session.quality.frameRate}fps
                        {session.hasAudio ? ' · 含声音' : ''}
                        {session.paused ? ' · 已暂停' : ''}
                        {session.viewers ? ` · ${session.viewers} 人观看` : ''}
                      </span>
                    </div>
                    {mine && watching ? (
                      <button className="ghost-btn danger" onClick={onStopWatching}>
                        <EyeOff size={13} /> 停止观看
                      </button>
                    ) : (
                      <button
                        className="ghost-btn"
                        disabled={busy === `watch:${session.sid}` || (watching && !mine)}
                        title={watching && !mine ? '先停止当前观看，再换另一路' : ''}
                        onClick={() => onWatch(session)}
                      >
                        {busy === `watch:${session.sid}` ? (
                          <Loader2 size={13} className="spin" />
                        ) : (
                          <Eye size={13} />
                        )}
                        观看
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      )}

      {inRoom && (
        <section className="share-card">
          <div className="share-card-title">
            <Users size={14} strokeWidth={2} />
            房间成员
            <span className="share-count">{link.peers.length}</span>
            {watching && <StatusPill status={viewerStatus(viewer)} className="share-card-pill" />}
          </div>
          <ul className="share-peers">
            <li className="online self">
              <span className="share-peer-dot" />
              <span className="share-peer-name">{nickname}（你）</span>
              <span className="share-peer-meta">观众</span>
            </li>
            {peers.map((peer) => (
              <li key={peer.id} className="online">
                <span className="share-peer-dot" />
                <span className="share-peer-name">{peer.name || peer.id}</span>
                <span className="share-peer-meta">{peer.role === 'host' ? '房主' : '观众'}</span>
              </li>
            ))}
          </ul>
          {peers.length === 0 && <p className="share-hint">房间里只有你，等房主进来。</p>}
        </section>
      )}
    </>
  )
}
