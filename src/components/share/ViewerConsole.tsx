import type { CSSProperties, RefObject } from 'react'
import {
  AudioLines,
  ClipboardPaste,
  DoorOpen,
  ListVideo,
  Loader2,
  LogIn,
  LogOut,
  MessageSquareText,
  MonitorPlay,
  Play,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react'
import { Avatar } from '../Avatar'
import { resolutionLabel } from '../../share/quality'
import { linkStatus, pathLabel, viewerStatus } from '../../share/status'
import type {
  LinkPeer,
  LinkStatus,
  ShareProvider,
  ShareSessionInfo,
  ViewerState,
} from '../../share/types'
import { hueFromString, StatusBadge } from './StudioBits'

function sourceInitial(name: string): string {
  return Array.from(name.trim())[0] || '友'
}

/**
 * 观看者侧栏。
 *
 * 没进房间时只有「粘贴 → 进入」一条路；进房后，这里变成房间大厅：
 * 先看正在共享的画面，再看成员。观看中的本机控制（暂停、静音、全屏）
 * 全在画面下方，不会和共享者的发布控制混在一起。
 */
export function ViewerConsole({
  viewer,
  link,
  provider,
  remote,
  peers,
  nickname,
  busy,
  inviteCode,
  inputRef,
  onInviteCodeChange,
  onJoinByCode,
  onPasteInvite,
  onWatch,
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
  inputRef: RefObject<HTMLTextAreaElement | null>
  onInviteCodeChange: (value: string) => void
  onJoinByCode: () => void
  onPasteInvite: () => void
  onWatch: (session: ShareSessionInfo) => void
  onLeaveRoom: () => void
  onRefresh: () => void
}) {
  const inRoom = link.phase === 'ready' || link.phase === 'listening'
  const joiningRoom = !inRoom && (link.phase === 'joining' || busy === 'join')
  const joined = inRoom || joiningRoom
  const viewing = viewer.stage !== 'idle'
  const watching = viewing
  const selfPeer = link.peers.find((peer) => peer.me)
  const hostName =
    peers.find((peer) => peer.role === 'host')?.name ||
    remote.find((session) => session.hostId === link.hostId)?.hostName ||
    (selfPeer?.role === 'host' ? nickname : '') ||
    '房主朋友'
  const activeSession = remote.find((session) => session.sid === viewer.sid) || null
  const status = viewing ? viewerStatus(viewer) : linkStatus(link, provider)

  const headline = joiningRoom
    ? '正在加入房间'
    : viewing
      ? viewer.stage === 'ended'
        ? '这次观看已结束'
        : viewer.stage === 'error'
          ? '画面连接中断'
          : `${viewer.hostName || hostName} 的共享`
      : inRoom
        ? '房间大厅'
        : '加入放映房间'

  const subline = joiningRoom
    ? '正在和房主建立加密连接，通常几秒内完成。'
    : viewing
      ? scenarioSubline(viewer, activeSession)
      : inRoom
        ? remote.length > 0
          ? `房主是 ${hostName}，现在有 ${remote.length} 路画面可看。`
          : `${hostName} 的房间已经连上，等第一路画面出现。`
        : '把好友发来的邀请码贴进来，就能进入同一间放映室。'

  const kicker =
    inRoom || joiningRoom ? `房间 ${link.room || '连接中'}` : '观放入口'

  return (
    <div className="sr-console-inner">
      <div className="sr-console-head">
        <div className="sr-console-title">
          <span className="sr-kicker">{kicker}</span>
          <h2>{headline}</h2>
        </div>
        <StatusBadge status={status} />
      </div>

      {!joiningRoom && <p className="sr-console-sub">{subline}</p>}

      {link.error && !joiningRoom && (
        <div className="sr-inline-alert is-danger" role="alert">
          <span>{link.error}</span>
        </div>
      )}

      {joiningRoom ? (
        <div className="sr-joining">
          <span className="sr-joining-orb" aria-hidden="true">
            <Loader2 size={22} className="spin" />
          </span>
          <b>正在敲门…</b>
          <p>连接成功后，这间房里可看的画面会自动列出来。</p>
        </div>
      ) : !joined ? (
        <>
          <form
            className="sr-join-form"
            onSubmit={(event) => {
              event.preventDefault()
              if (inviteCode.trim() && !joiningRoom) onJoinByCode()
            }}
          >
            <label htmlFor="sr-invite-input" className="sr-field-label">
              邀请码
            </label>
            <div className="sr-invite-field">
              <textarea
                id="sr-invite-input"
                ref={inputRef}
                rows={2}
                value={inviteCode}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                placeholder="粘贴好友发来的 RS3 共享邀请码…"
                onChange={(event) => onInviteCodeChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault()
                    if (inviteCode.trim() && !joiningRoom) onJoinByCode()
                  }
                }}
              />
              <button
                type="button"
                className="sr-paste-btn"
                onClick={onPasteInvite}
              >
                <ClipboardPaste size={13} strokeWidth={1.9} />
                粘贴
              </button>
            </div>
            <p className="sr-input-hint">
              也可以直接粘贴整段聊天消息，我们会自动认出里面的邀请码。
            </p>
            <button
              type="submit"
              className="sr-btn sr-btn-primary sr-btn-xl sr-btn-block"
              disabled={!inviteCode.trim() || joiningRoom}
            >
              <LogIn size={17} strokeWidth={2} />
              <span>{joiningRoom ? '正在加入…' : '进入房间'}</span>
            </button>
          </form>

          <div className="sr-chat-tip">
            <span className="sr-chat-tip-icon" aria-hidden="true">
              <MessageSquareText size={15} strokeWidth={1.9} />
            </span>
            <p>聊天里的「屏幕共享邀请」卡片也可以直接点开，会自动来到这里。</p>
          </div>

          <div className="sr-guide">
            <span className="sr-kicker">第一次看？三步就好</span>
            <ol>
              <li>
                <i>1</i>
                <div>
                  <b>进入房间</b>
                  <span>识别邀请码后，连接房主或中继信令。</span>
                </div>
              </li>
              <li>
                <i>2</i>
                <div>
                  <b>选一路画面</b>
                  <span>房间里可以同时有多路共享，点「观看」就行。</span>
                </div>
              </li>
              <li>
                <i>3</i>
                <div>
                  <b>舒服地看</b>
                  <span>暂停、静音与全屏只影响你，不会打扰到别人。</span>
                </div>
              </li>
            </ol>
          </div>
        </>
      ) : (
        <>
          {viewing && viewer.transport && (
            <div className="sr-transport-strip" aria-label="当前链路">
              <span>
                <small>链路</small>
                <b>{pathLabel(viewer.transport.path)}</b>
              </span>
              <span>
                <small>往返延迟</small>
                <b>{viewer.transport.rttMs} ms</b>
              </span>
              <span>
                <small>丢包</small>
                <b>{viewer.transport.lostPercent}%</b>
              </span>
            </div>
          )}

          <section className="sr-section" aria-label="可观看的共享">
            <div className="sr-section-head">
              <div className="sr-section-title">
                <span className="sr-section-icon">
                  <ListVideo size={15} strokeWidth={1.9} />
                </span>
                <h3>可观看的共享</h3>
              </div>
              <div className="sr-section-tools">
                <span className="sr-count">{remote.length} 路</span>
                <button
                  type="button"
                  className="sr-mini-icon-btn"
                  aria-label="刷新共享列表"
                  title="刷新共享列表"
                  onClick={onRefresh}
                >
                  <RefreshCw size={13} strokeWidth={2} />
                </button>
              </div>
            </div>

            {remote.length === 0 ? (
              <div className="sr-waiting-box">
                <span className="sr-radar" aria-hidden="true">
                  <i />
                  <MonitorPlay size={21} strokeWidth={1.7} />
                </span>
                <b>还在等第一路画面</b>
                <p>房主开始共享后会自动出现在这里，不用退出重进。</p>
                <button type="button" className="sr-text-btn" onClick={onRefresh}>
                  <RefreshCw size={12} strokeWidth={2} />
                  刷新看看
                </button>
              </div>
            ) : (
              <ul className="sr-share-list">
                {remote.map((session) => {
                  const mine = viewing && viewer.sid === session.sid
                  const connecting = mine && (viewer.stage === 'joining' || viewer.stage === 'waiting')
                  const watchBusy = busy === `watch:${session.sid}`
                  const disabled = watchBusy || connecting || (watching && !mine)
                  const host = session.hostName || '好友'
                  const hue = hueFromString(session.hostId + session.sid)
                  const style = { '--sr-thumb-hue': hue } as CSSProperties
                  return (
                    <li
                      key={session.sid}
                      className={`sr-share-row${mine ? ' is-active' : ''}${
                        session.paused ? ' is-paused' : ''
                      }`}
                    >
                      <span className="sr-share-thumb" style={style} aria-hidden="true">
                        <span className="sr-thumb-window">
                          <i />
                          <i />
                          <i />
                        </span>
                        <span className="sr-thumb-badge">
                          <i />
                          {session.paused ? '已暂停' : '直播中'}
                        </span>
                      </span>
                      <div className="sr-share-copy">
                        <span className="sr-share-host">{host}</span>
                        <b>{session.name || session.sourceName || '共享画面'}</b>
                        <span className="sr-share-meta">
                          {resolutionLabel(session.quality.resolution)} ·{' '}
                          {session.quality.frameRate} fps
                          {session.hasAudio ? ' · 有声音' : ''}
                        </span>
                      </div>
                      {mine ? (
                        <span className={`sr-watch-state${connecting ? ' is-busy' : ''}`}>
                          {connecting ? (
                            <Loader2 size={12} className="spin" />
                          ) : (
                            <AudioLines size={13} strokeWidth={2} />
                          )}
                          {connecting ? '接入中' : '观看中'}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="sr-watch-btn"
                          disabled={disabled}
                          title={
                            watching && !mine ? '先停止正在看的画面，再切换到这一路' : ''
                          }
                          onClick={() => onWatch(session)}
                        >
                          {watchBusy ? (
                            <Loader2 size={12} className="spin" />
                          ) : (
                            <Play size={12} strokeWidth={2.3} />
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

          <section className="sr-section sr-members-section" aria-label="房间成员">
            <div className="sr-section-head">
              <div className="sr-section-title">
                <span className="sr-section-icon">
                  <ShieldCheck size={15} strokeWidth={1.9} />
                </span>
                <h3>房间成员</h3>
              </div>
              <span className="sr-count">{peers.length + 1} 人</span>
            </div>
            <ul className="sr-member-list">
              <li className="is-self">
                <Avatar
                  letter={sourceInitial(nickname)}
                  hue={hueFromString(nickname)}
                  size={32}
                />
                <div className="sr-member-copy">
                  <b>
                    {nickname} <span>（你）</span>
                  </b>
                  <small>已加入这场放映</small>
                </div>
                <em>{selfPeer?.role === 'host' ? '房主' : '你'}</em>
              </li>
              {peers.map((peer) => {
                const name = peer.name || '房间成员'
                return (
                  <li key={peer.id}>
                    <Avatar
                      letter={sourceInitial(name)}
                      hue={hueFromString(peer.id + name)}
                      size={32}
                    />
                    <div className="sr-member-copy">
                      <b>{name}</b>
                      <small>{peer.role === 'host' ? '正在主持这间房' : '已加入房间'}</small>
                    </div>
                    <em className={peer.role === 'host' ? 'is-host' : ''}>
                      {peer.role === 'host' ? '房主' : '观众'}
                    </em>
                  </li>
                )
              })}
            </ul>
          </section>

          <div className="sr-console-foot">
            <span>
              <DoorOpen size={13} strokeWidth={1.8} />
              {watching ? '离开会同时退出当前观看' : '离开后仍可凭邀请码再进来'}
            </span>
            <button type="button" className="sr-text-btn is-danger" onClick={onLeaveRoom}>
              <LogOut size={13} strokeWidth={1.9} />
              离开房间
            </button>
          </div>
        </>
      )}
    </div>
  )
}

function scenarioSubline(
  viewer: ViewerState,
  session: ShareSessionInfo | null,
): string {
  if (viewer.localPaused && (viewer.stage === 'playing' || viewer.stage === 'paused')) {
    return '你暂停了本机画面，共享者还在继续。'
  }
  switch (viewer.stage) {
    case 'joining':
      return viewer.retries > 0
        ? `连接不太顺，正在重试（${viewer.retries}/3）…`
        : '正在和共享者握手，马上就好。'
    case 'waiting':
      return '自动播放被拦住了，点击画面里的「播放画面」即可。'
    case 'paused':
      return '共享者暂时暂停了画面，恢复后会立刻继续。'
    case 'playing':
      return session
        ? `${session.sourceName || session.name} · ${session.quality.frameRate} fps${
            session.hasAudio ? ' · 含声音' : ''
          }`
        : '画面正常播放中。'
    case 'ended':
      return '对方停止了共享或离开了房间，可以返回列表再看别的。'
    case 'error':
      return viewer.failure?.message || '画面没能接上，返回列表后可以换一路再试。'
    default:
      return ''
  }
}
