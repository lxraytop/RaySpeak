import { useEffect, useRef, type ReactNode, type RefObject } from 'react'
import {
  Activity,
  ArrowRight,
  Check,
  ClipboardPaste,
  EyeOff,
  Headphones,
  Link2,
  Loader2,
  Maximize2,
  Minimize2,
  Monitor,
  MonitorUp,
  Pause,
  Play,
  RefreshCw,
  Sparkles,
  Square,
  TriangleAlert,
  Users,
  Volume2,
  VolumeX,
  WifiOff,
} from 'lucide-react'
import { pathLabel } from '../../share/status'
import type {
  HostState,
  ShareSessionInfo,
  ViewerState,
} from '../../share/types'
import type { ShareMode } from './StudioHeader'

function StagePosterHost() {
  return (
    <div className="sr-poster sr-poster-host" aria-hidden="true">
      <span className="sr-poster-ring ring-one" />
      <span className="sr-poster-ring ring-two" />
      <div className="sr-poster-window">
        <div className="sr-poster-chrome">
          <span className="sr-chrome-dots">
            <i />
            <i />
            <i />
          </span>
          <em>屏幕预览</em>
          <span className="sr-chrome-badge">16:9</span>
        </div>
        <div className="sr-poster-art">
          <div className="sr-poster-art-copy">
            <small>BIG IDEAS, TOGETHER</small>
            <strong>
              把灵感
              <br />
              放大给彼此看
            </strong>
            <span className="sr-poster-line" />
            <span className="sr-poster-line is-short" />
          </div>
          <div className="sr-poster-sculpture">
            <i />
            <i />
            <i />
          </div>
          <div className="sr-poster-dots">
            <i />
            <i />
            <i />
          </div>
        </div>
      </div>
      <div className="sr-poster-chip chip-source">
        <span>
          <MonitorUp size={15} strokeWidth={1.9} />
        </span>
        <div>
          <b>整屏 / 窗口</b>
          <small>由你挑选</small>
        </div>
      </div>
      <div className="sr-poster-chip chip-invite">
        <span>
          <Link2 size={15} strokeWidth={1.9} />
        </span>
        <div>
          <b>一键邀请</b>
          <small>邀请码自动生成</small>
        </div>
      </div>
      <span className="sr-poster-spark spark-one" />
      <span className="sr-poster-spark spark-two" />
    </div>
  )
}

function StagePosterInvite({ joined }: { joined: boolean }) {
  return (
    <div
      className={`sr-poster sr-poster-invite${joined ? ' is-joined' : ''}`}
      aria-hidden="true"
    >
      <span className="sr-poster-ring ring-one" />
      <span className="sr-poster-ring ring-two" />
      <div className="sr-pass is-back">
        <div className="sr-pass-top">
          <span className="sr-pass-mark">
            <MonitorUp size={14} strokeWidth={2} />
          </span>
          <span>RS3 · INVITATION</span>
        </div>
        <strong>给你的专属座位</strong>
        <span className="sr-pass-dots">••••••</span>
      </div>
      <div className="sr-pass is-front">
        <div className="sr-pass-top">
          <span className="sr-pass-mark">
            <Play size={13} strokeWidth={2.2} fill="currentColor" />
          </span>
          <span>SCREENING PASS</span>
        </div>
        <strong>
          一起看，
          <br />
          才更有意思。
        </strong>
        <div className="sr-pass-perf">
          <i />
          <i />
          <i />
          <i />
          <i />
          <i />
          <i />
          <i />
        </div>
        <div className="sr-pass-foot">
          <span>ADMIT ONE</span>
          <b>共享邀请</b>
        </div>
        {joined && (
          <span className="sr-pass-stamp">
            <Check size={13} strokeWidth={2.8} /> 已入场
          </span>
        )}
      </div>
      <div className="sr-poster-chip chip-view">
        <span>
          <Headphones size={15} strokeWidth={1.9} />
        </span>
        <div>
          <b>只看你想看的</b>
          <small>暂停 · 静音 · 全屏</small>
        </div>
      </div>
      <span className="sr-poster-spark spark-one" />
      <span className="sr-poster-spark spark-two" />
    </div>
  )
}

function StageOverlay({
  tone,
  icon,
  title,
  text,
  action,
  soft = false,
}: {
  tone: 'busy' | 'warn' | 'off' | 'bad'
  icon: ReactNode
  title: string
  text?: string
  action?: ReactNode
  soft?: boolean
}) {
  return (
    <div className={`sr-overlay is-${tone}${soft ? ' is-soft' : ''}`} role="status">
      <div className="sr-overlay-card">
        <span className="sr-overlay-icon" aria-hidden="true">
          {icon}
        </span>
        <div className="sr-overlay-copy">
          <b>{title}</b>
          {text && <p>{text}</p>}
        </div>
        {action && <div className="sr-overlay-actions">{action}</div>}
      </div>
    </div>
  )
}

/**
 * 共享舞台：一块始终占据页面主视觉的 16:9 画布。
 *
 * - 待机：按当前角色展示不同的场景与下一步入口；
 * - 共享中：本机预览 + 发布工具条（换画面 / 暂停共享 / 停止共享）；
 * - 观看中：远端画面 + 本机播放条（静音 / 暂停观看 / 停止观看）。
 *
 * 发布控制与本地播放控制刻意分开命名；暂停观看永远不会被误写成暂停共享。
 */
export function StudioCanvas({
  host,
  viewer,
  viewerHasAudio,
  mode,
  inRoom,
  remoteCount,
  lobbyShare,
  busy,
  canStart,
  environmentLabel,
  theater,
  stageRef,
  onStart,
  onPlayBlocked,
  onPlay,
  onToggleViewerPause,
  onExitView,
  onPauseShare,
  onResumeShare,
  onStopShare,
  onSwitchPicture,
  onToggleFullscreen,
  onToggleAudio,
  onStopWatching,
  onPasteInvite,
  onFocusJoin,
  onWatchLobby,
  onRefresh,
}: {
  host: HostState
  viewer: ViewerState
  /** 当前观看的会话是否带声音；没有音轨时禁用自己的静音按钮，避免空操作。 */
  viewerHasAudio: boolean
  mode: ShareMode
  inRoom: boolean
  remoteCount: number
  lobbyShare: ShareSessionInfo | null
  busy: string
  canStart: boolean
  environmentLabel: string
  theater: boolean
  stageRef: RefObject<HTMLDivElement | null>
  onStart: () => void
  onPlayBlocked: () => void
  onPlay: () => void
  onToggleViewerPause: () => void
  onExitView: () => void
  onPauseShare: () => void
  onResumeShare: () => void
  onStopShare: () => void
  onSwitchPicture: () => void
  onToggleFullscreen: () => void
  onToggleAudio: () => void
  onStopWatching: () => void
  onPasteInvite: () => void
  onFocusJoin: () => void
  onWatchLobby: () => void
  onRefresh: () => void
}) {
  const localRef = useRef<HTMLVideoElement>(null)
  const remoteRef = useRef<HTMLVideoElement>(null)
  const viewing = viewer.stage !== 'idle'
  const hostLive = host.phase === 'live' || host.phase === 'starting'
  const ending = host.phase === 'ending'
  const showHostVideo = !viewing && hostLive
  const failedStop = host.phase === 'ended' || host.phase === 'error'
  const showIdleScene = !viewing && !hostLive && !ending && !failedStop
  const viewerCanStop =
    viewer.stage === 'joining' ||
    viewer.stage === 'waiting' ||
    viewer.stage === 'playing' ||
    viewer.stage === 'paused'
  const viewerCanPause =
    viewer.stage === 'playing' || (viewer.stage === 'paused' && viewer.localPaused)
  const lobbyBusy = Boolean(lobbyShare && busy === `watch:${lobbyShare.sid}`)

  useEffect(() => {
    if (localRef.current) localRef.current.srcObject = host.stream ?? null
  }, [host.stream, showHostVideo])

  useEffect(() => {
    const element = remoteRef.current
    if (!element) return
    element.srcObject = viewer.stream ?? null
    if (!viewer.stream) return
    void element.play().catch(() => onPlayBlocked())
  }, [viewer.stream, viewing, onPlayBlocked])

  const viewerTitle = viewer.hostName || '好友'
  const viewerLocallyPaused =
    viewer.localPaused && (viewer.stage === 'playing' || viewer.stage === 'paused')
  const viewerHudLabel =
    viewer.stage === 'joining'
      ? viewer.retries > 0
        ? `正在重连（${viewer.retries}/3）`
        : '正在接入'
      : viewer.stage === 'waiting'
        ? '等待播放'
        : viewerLocallyPaused
          ? '本机已暂停'
          : viewer.stage === 'paused'
            ? '共享者已暂停'
          : viewer.stage === 'ended'
            ? '共享已结束'
            : viewer.stage === 'error'
              ? '连接中断'
              : '正在观看'

  return (
    <div
      ref={stageRef}
      className={`sr-stage${theater ? ' is-theater' : ''}${
        viewing ? ' is-viewing' : hostLive ? ' is-broadcasting' : ' is-idle'
      }`}
    >
      {viewing && (
        <video
          ref={remoteRef}
          autoPlay
          playsInline
          className="sr-video"
          onClick={() => {
            if (viewer.needsPlay) onPlay()
          }}
        />
      )}
      {showHostVideo && (
        <video ref={localRef} autoPlay muted playsInline className="sr-video" />
      )}
      <span className="sr-stage-vignette" aria-hidden="true" />

      {showIdleScene && (
        <div className="sr-idle-scene">
          <div className="sr-hero-bg" aria-hidden="true">
            <span className="sr-hero-glow glow-one" />
            <span className="sr-hero-glow glow-two" />
            <span className="sr-hero-grid" />
          </div>

          {mode === 'host' ? (
            <div className="sr-hero">
              <div className="sr-hero-copy">
                <span className="sr-hero-eyebrow">
                  <Sparkles size={12} strokeWidth={2} />
                  你的屏幕，值得被看见
                </span>
                <h2>
                  把这一屏，
                  <br />
                  <em>变成大家的现场。</em>
                </h2>
                <p>
                  高清、低延迟，语音继续聊。选好画质，剩下的事交给 RaySpeak。
                </p>
                <div className="sr-hero-actions">
                  <button
                    type="button"
                    className="sr-btn sr-btn-primary sr-btn-hero"
                    disabled={!canStart || busy === 'start'}
                    onClick={onStart}
                  >
                    {busy === 'start' ? (
                      <Loader2 size={17} className="spin" />
                    ) : (
                      <MonitorUp size={17} strokeWidth={2} />
                    )}
                    {busy === 'start' ? '正在开始…' : '选择画面并开始'}
                    {busy !== 'start' && <ArrowRight size={16} strokeWidth={2.1} />}
                  </button>
                </div>
              </div>
              <StagePosterHost />
            </div>
          ) : (
            <div className="sr-hero">
              <div className="sr-hero-copy">
                <span className="sr-hero-eyebrow">
                  <Sparkles size={12} strokeWidth={2} />
                  {inRoom ? '房间大厅 · 已入场' : '加入一场放映'}
                </span>
                {inRoom ? (
                  <>
                    <h2>
                      {remoteCount > 0 ? (
                        <>
                          房间里已有
                          <br />
                          <em>{remoteCount} 路画面正在等你。</em>
                        </>
                      ) : (
                        <>
                          放映即将开始，
                          <br />
                          <em>先找个位置坐下。</em>
                        </>
                      )}
                    </h2>
                    <p>
                      {remoteCount > 0
                        ? '从下面直接看第一路，或者到右侧挑你更想看的画面。'
                        : '房主开始共享后，画面会自动出现在右侧。不用退出，也不用重新输入邀请码。'}
                    </p>
                    <div className="sr-hero-actions">
                      {lobbyShare ? (
                        <button
                          type="button"
                          className="sr-btn sr-btn-primary sr-btn-hero"
                          disabled={lobbyBusy || viewer.stage !== 'idle'}
                          onClick={onWatchLobby}
                        >
                          {lobbyBusy ? (
                            <Loader2 size={17} className="spin" />
                          ) : (
                            <Play size={15} strokeWidth={2.2} fill="currentColor" />
                          )}
                          {lobbyBusy
                            ? '正在接入…'
                            : `观看 ${lobbyShare.hostName || '好友'} 的共享`}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="sr-btn sr-btn-glass sr-btn-hero"
                          onClick={onRefresh}
                        >
                          <RefreshCw size={15} strokeWidth={2} />
                          刷新共享列表
                        </button>
                      )}
                    </div>
                  </>
                ) : (
                  <>
                    <h2>
                      好友的屏幕，
                      <br />
                      <em>已经为你留好座位。</em>
                    </h2>
                    <p>
                      粘贴邀请码进入房间，再选想看的画面。暂停、静音、全屏都只影响你。
                    </p>
                    <div className="sr-hero-actions">
                      <button
                        type="button"
                        className="sr-btn sr-btn-primary sr-btn-hero"
                        onClick={() => {
                          onPasteInvite()
                          onFocusJoin()
                        }}
                      >
                        <ClipboardPaste size={16} strokeWidth={1.9} />
                        从剪贴板粘贴邀请码
                      </button>
                      <button type="button" className="sr-hero-link" onClick={onFocusJoin}>
                        手动输入
                        <ArrowRight size={13} strokeWidth={2} />
                      </button>
                    </div>
                  </>
                )}
              </div>
              <StagePosterInvite joined={inRoom} />
            </div>
          )}
        </div>
      )}

      {showIdleScene && (
        <div className="sr-hud">
          <div className="sr-hud-left">
            <span className="sr-hud-chip is-state">
              <i aria-hidden="true" />
              {mode === 'host'
                ? '待机 · 准备开播'
                : inRoom
                  ? '已入场 · 等待画面'
                  : '待机 · 等待邀请'}
            </span>
            {environmentLabel && (
              <span className="sr-hud-chip is-env">{environmentLabel}</span>
            )}
          </div>
          <span className="sr-hud-chip">P2P 直连优先</span>
        </div>
      )}

      {hostLive && (
        <div className="sr-hud">
          <div className="sr-hud-left">
            <span
              className={`sr-live-pill${host.paused ? ' is-paused' : ''}${
                host.phase === 'starting' ? ' is-starting' : ''
              }`}
            >
              <i aria-hidden="true" />
              {host.phase === 'starting'
                ? '正在开启'
                : host.paused
                  ? '共享已暂停'
                  : '正在共享'}
            </span>
            <span className="sr-hud-chip">
              <Monitor size={12} strokeWidth={2} />
              本地预览
            </span>
          </div>
          <span className="sr-hud-chip">
            <Users size={12} strokeWidth={2} />
            {host.viewers.length} 人观看
          </span>
        </div>
      )}

      {viewing && (
        <div className="sr-hud">
          <div className="sr-hud-left">
            <span
              className={`sr-live-pill${
                viewerLocallyPaused || viewer.stage === 'paused' || viewer.stage === 'ended'
                  ? ' is-paused'
                  : viewer.stage === 'joining' || viewer.stage === 'waiting'
                    ? ' is-starting'
                    : ''
              }`}
            >
              <i aria-hidden="true" />
              {viewerHudLabel}
            </span>
            <span className="sr-hud-chip">{viewerTitle} 的画面</span>
          </div>
          {viewer.transport && (
            <span className="sr-hud-chip">
              <Activity size={12} strokeWidth={2} />
              {pathLabel(viewer.transport.path)} · {viewer.transport.rttMs} ms
            </span>
          )}
        </div>
      )}

      {!viewing && host.phase === 'starting' && (
        <StageOverlay
          tone="busy"
          icon={<Loader2 size={22} className="spin" />}
          title="正在开启共享…"
          text="正在连接采集与编码管线，请稍候。"
        />
      )}
      {!viewing && host.phase === 'live' && host.paused && (
        <StageOverlay
          tone="warn"
          soft
          icon={<Pause size={21} strokeWidth={2} />}
          title="共享已暂停"
          text="朋友会看到暂停提示，点下方「继续共享」即可恢复。"
        />
      )}
      {!viewing && ending && (
        <StageOverlay
          tone="busy"
          icon={<Loader2 size={22} className="spin" />}
          title="正在结束共享…"
          text="正在通知观众并释放画面。"
        />
      )}
      {!viewing && host.phase === 'ended' && (
        <StageOverlay
          tone="off"
          icon={<MonitorUp size={22} strokeWidth={1.8} />}
          title="本次共享已结束"
          text={
            inRoom
              ? '房间还开着。你可以留在房间里，或者直接再共享一次。'
              : '画面已经收起，准备下一次开场吧。'
          }
          action={
            <button
              type="button"
              className="sr-btn sr-btn-primary"
              disabled={!canStart}
              onClick={onStart}
            >
              <MonitorUp size={15} strokeWidth={2} />
              重新开始共享
            </button>
          }
        />
      )}
      {!viewing && host.phase === 'error' && (
        <StageOverlay
          tone="bad"
          icon={<TriangleAlert size={22} strokeWidth={2} />}
          title="这次没有开成"
          text={host.failure?.message || '查看排障建议后可以再试一次。'}
          action={
            <button
              type="button"
              className="sr-btn sr-btn-primary"
              disabled={!canStart}
              onClick={onStart}
            >
              <MonitorUp size={15} strokeWidth={2} />
              重试共享
            </button>
          }
        />
      )}

      {viewing && viewer.stage === 'joining' && (
        <StageOverlay
          tone="busy"
          icon={<Loader2 size={22} className="spin" />}
          title={viewer.retries > 0 ? `正在重新连接（${viewer.retries}/3）…` : '正在连接共享者…'}
          text="通常几秒内出画面；超过 30 秒会提示超时。"
        />
      )}
      {viewing && viewer.stage === 'waiting' && (
        <StageOverlay
          tone="warn"
          icon={<Play size={21} strokeWidth={2} />}
          title="点击一下，开始播放"
          text="系统拦住了自动播放，点这里就能继续看。"
          action={
            <button type="button" className="sr-btn sr-btn-primary" onClick={onPlay}>
              <Play size={15} strokeWidth={2.2} fill="currentColor" />
              播放画面
            </button>
          }
        />
      )}
      {viewing &&
        (viewer.stage === 'paused' || (viewer.stage === 'playing' && viewer.localPaused)) && (
        <StageOverlay
          tone="warn"
          soft
          icon={<Pause size={21} strokeWidth={2} />}
          title={viewer.localPaused ? '你暂停了本机观看' : '共享者暂停了画面'}
          text={
            viewer.localPaused
              ? '只影响你自己，共享者仍在继续分享。'
              : '共享者恢复后会立即继续播放。'
          }
          action={
            viewer.localPaused ? (
              <button type="button" className="sr-btn sr-btn-primary" onClick={onToggleViewerPause}>
                <Play size={15} strokeWidth={2.2} fill="currentColor" />
                继续观看
              </button>
            ) : undefined
          }
        />
      )}
      {viewing && viewer.stage === 'ended' && (
        <StageOverlay
          tone="off"
          icon={<EyeOff size={22} strokeWidth={1.8} />}
          title="这次观看已结束"
          text="对方停止了共享或离开了房间。回到列表可以再看别的画面。"
          action={
            <button type="button" className="sr-btn sr-btn-glass" onClick={onExitView}>
              返回共享列表
            </button>
          }
        />
      )}
      {viewing && viewer.stage === 'error' && (
        <StageOverlay
          tone="bad"
          icon={<WifiOff size={22} strokeWidth={2} />}
          title="画面没有接上"
          text={
            viewer.failure?.message ||
            '请确认邀请码里的地址能连通，或者让共享者检查网络。'
          }
          action={
            <button type="button" className="sr-btn sr-btn-glass" onClick={onExitView}>
              返回共享列表
            </button>
          }
        />
      )}

      {hostLive && host.stats?.ended && (
        <div className="sr-stage-warning" role="alert">
          <TriangleAlert size={14} strokeWidth={2} />
          采集已中断：显示器被拔掉、锁屏或远程桌面会话切换了。重新开始共享即可恢复。
        </div>
      )}

      {hostLive && (
        <div className="sr-dock" role="toolbar" aria-label="共享控制">
          <button
            type="button"
            className="sr-dock-btn"
            disabled={host.phase === 'starting' || busy === 'source'}
            onClick={onSwitchPicture}
            title="重新挑选要共享的屏幕或窗口，观众不会断线"
          >
            {busy === 'source' ? (
              <Loader2 size={14} className="spin" />
            ) : (
              <RefreshCw size={14} strokeWidth={1.9} />
            )}
            <span>换画面</span>
          </button>
          <button
            type="button"
            className="sr-dock-btn"
            disabled={host.phase === 'starting'}
            onClick={host.paused ? onResumeShare : onPauseShare}
          >
            {host.paused ? (
              <Play size={14} strokeWidth={2.1} />
            ) : (
              <Pause size={14} strokeWidth={2} />
            )}
            <span>{host.paused ? '继续共享' : '暂停共享'}</span>
          </button>
          <button type="button" className="sr-dock-btn" onClick={onToggleFullscreen}>
            {theater ? (
              <Minimize2 size={14} strokeWidth={1.9} />
            ) : (
              <Maximize2 size={14} strokeWidth={1.9} />
            )}
            <span>{theater ? '退出全屏' : '全屏'}</span>
          </button>
          <span className="sr-dock-divider" aria-hidden="true" />
          <button
            type="button"
            className="sr-dock-btn is-danger"
            onClick={onStopShare}
          >
            <Square size={12} strokeWidth={2} fill="currentColor" />
            <span>停止共享</span>
          </button>
        </div>
      )}

      {viewing && viewerCanStop && (
        <div className="sr-dock" role="toolbar" aria-label="观看控制">
          <button
            type="button"
            className="sr-dock-btn"
            aria-pressed={viewer.audioMuted}
            disabled={!viewerHasAudio}
            onClick={onToggleAudio}
            title={
              viewerHasAudio
                ? viewer.audioMuted
                  ? '取消静音'
                  : '只静音共享声音，不影响别人'
                : '这路共享没有声音'
            }
          >
            {viewer.audioMuted ? (
              <VolumeX size={14} strokeWidth={1.9} />
            ) : (
              <Volume2 size={14} strokeWidth={1.9} />
            )}
            <span>{viewer.audioMuted ? '取消静音' : '静音'}</span>
          </button>
          <button
            type="button"
            className="sr-dock-btn"
            disabled={!viewerCanPause}
            onClick={onToggleViewerPause}
            title="只暂停你这边的观看"
          >
            {viewer.localPaused ? (
              <Play size={14} strokeWidth={2.1} />
            ) : (
              <Pause size={14} strokeWidth={2} />
            )}
            <span>{viewer.localPaused ? '继续观看' : '暂停观看'}</span>
          </button>
          <button type="button" className="sr-dock-btn" onClick={onToggleFullscreen}>
            {theater ? (
              <Minimize2 size={14} strokeWidth={1.9} />
            ) : (
              <Maximize2 size={14} strokeWidth={1.9} />
            )}
            <span>{theater ? '退出全屏' : '全屏'}</span>
          </button>
          <span className="sr-dock-divider" aria-hidden="true" />
          <button
            type="button"
            className="sr-dock-btn is-danger"
            onClick={onStopWatching}
          >
            <EyeOff size={14} strokeWidth={1.9} />
            <span>停止观看</span>
          </button>
        </div>
      )}
    </div>
  )
}
