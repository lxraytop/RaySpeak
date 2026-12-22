import { TriangleAlert, X } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { isTauri } from '../protocol'
import { share } from '../share'
import { isPrivateSignalUrl, shareConfig, type ShareConfig } from '../share/config'
import { needsFailureHelp } from '../share/failure'
import type { ShareQuality } from '../share/types'
import { encodeInvite, findShareInvite, type ShareInvite } from '../screenShareInvite'
import { FailureDialog } from './share/FailureDialog'
import { HostConsole } from './share/HostConsole'
import { ShareAdvancedDrawer } from './share/ShareAdvancedDrawer'
import { StudioCanvas } from './share/StudioCanvas'
import { StudioHeader, type ShareMode } from './share/StudioHeader'
import { StudioNowbar } from './share/StudioNowbar'
import { ViewerConsole } from './share/ViewerConsole'
import '../styles/share.css'

interface Props {
  channelId: string
  channelName: string
  nickname: string
  connected: boolean
  demoMode: boolean
  invite?: ShareInvite | null
  onJoinInvite: (invite: ShareInvite) => void
  onInviteApplied: () => void
  /** 开始共享时往当前 TeamSpeak 频道发一条带邀请码的消息（触达还没打开共享页的人） */
  onAnnounceShare?: (text: string) => void
  onToast: (message: string) => void
}

/**
 * 屏幕共享页 ——「共享放映厅」。
 *
 * 页面结构完全围绕一块舞台展开：
 *
 *   ┌────────────── 顶栏：身份 / 角色切换 / 信令状态 ──────────────┐
 *   │  舞台（待机插画 / 本地预览 / 远端画面 + 浮动工具条）  控制台 │
 *   │  信息带（实测编码、链路或三步提示）                          │
 *   └──────────────────────────────────────────────────────────────┘
 *
 * - **共享屏幕**：待机时是一条「画质与声音 → 选画面开播」的直线；开播后控制台
 *   立即换成邀请与观众，画质收进折叠区，停止与暂停贴在画面上。
 * - **观看共享**：粘贴邀请码（整段聊天消息也能识别）→ 房间大厅 → 选一路画面。
 *   本机播放控制只属于观看者，不混进共享者的发布控制。
 *
 * 信令与媒体能力仍由 `src/share/` 提供，这里只负责页面与交互编排。
 * 采集必须是点击手势里的第一个异步动作（见 `startShare` → `share.startShare`）。
 */
export function ScreenSharePage({
  channelName,
  nickname,
  demoMode,
  invite,
  onInviteApplied,
  onAnnounceShare,
  onToast,
}: Props) {
  const state = useSyncExternalStore(share.subscribe, share.getSnapshot)
  const config = useSyncExternalStore(shareConfig.subscribe, shareConfig.get)
  const { link, host, viewer, provider } = state

  const [mode, setMode] = useState<ShareMode>('host')
  const [busy, setBusy] = useState('')
  const [pin, setPin] = useState('')
  const [inviteCode, setInviteCode] = useState('')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [failureOpen, setFailureOpen] = useState(false)
  const [theater, setTheater] = useState(false)
  const [dismissedNotice, setDismissedNotice] = useState<string | null>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const inviteInputRef = useRef<HTMLTextAreaElement>(null)

  const roomPeers = useMemo(() => state.peers.filter((peer) => !peer.me), [state.peers])
  const starting = host.phase === 'starting'
  const hostLive = host.phase === 'live' || starting
  const viewing = viewer.stage !== 'idle'
  const activeMode: ShareMode =
    hostLive || host.session ? 'host' : viewing ? 'viewer' : mode
  const canStart = isTauri && !demoMode && !starting
  const disabledHint = !isTauri
    ? '屏幕共享只在桌面版可用（浏览器演示模式没有硬件采集）。'
    : demoMode
      ? '演示模式下不会真的采集屏幕。'
      : ''
  const environmentLabel = demoMode ? '演示模式' : isTauri ? '' : '浏览器预览'
  const inRoom = link.phase === 'ready' || link.phase === 'listening'
  const locked = Boolean(host.session) || Boolean(viewer.sid) || starting
  const roleLocked =
    Boolean(host.session) ||
    hostLive ||
    viewing ||
    busy === 'join' ||
    busy === 'start' ||
    busy === 'source' ||
    busy === 'leave'

  // 控制面按需启动：只有这个页面挂载时才初始化（事件监听 + 房间内状态轮询）。
  useEffect(() => {
    share.setNickname(nickname)
    void share.init()
  }, [nickname])

  // 谁在活动就自动切到对应角色：开始共享或开始观看后不用自己再切页签。
  useEffect(() => {
    if (host.session) setMode('host')
  }, [host.session])
  useEffect(() => {
    if (viewer.sid) setMode('viewer')
  }, [viewer.sid])

  const joinRoom = useCallback(
    async (target: ShareInvite) => {
      if (share.getSnapshot().host.session) {
        onToast('你正在共享屏幕，先停止共享再加入别人的房间')
        return
      }
      setMode('viewer')
      setBusy('join')
      try {
        const failure = await share.joinRoom({
          url: target.url,
          room: target.room,
          pin: target.pin,
          name: nickname,
        })
        if (failure) {
          if (needsFailureHelp(failure)) setFailureOpen(true)
          else onToast(failure.message)
          return
        }
        setMode('viewer')
        onToast(`已加入 ${target.hostName || '好友'} 的房间，正在询问共享列表`)
        window.setTimeout(() => share.requestShares(true), 400)
      } finally {
        setBusy('')
      }
    },
    [nickname, onToast],
  )

  // 聊天里的邀请卡片 / 深链带进来的邀请码：进页面直接加入。
  useEffect(() => {
    if (!invite) return
    void joinRoom(invite)
    onInviteApplied()
  }, [invite, joinRoom, onInviteApplied])

  useEffect(() => {
    if (failureOpen) return
    if (host.failure && needsFailureHelp(host.failure)) {
      setFailureOpen(true)
      return
    }
    if (viewer.failure && needsFailureHelp(viewer.failure)) setFailureOpen(true)
  }, [host.failure, viewer.failure, failureOpen])

  // 新的声音问题要重新提醒一次，而不是被上一次的「关闭」永久吞掉。
  useEffect(() => {
    setDismissedNotice(null)
  }, [host.audioError])

  const setFullscreenMode = useCallback(async (next: boolean) => {
    setTheater(next)
    if (isTauri) {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window')
        await getCurrentWindow().setFullscreen(next)
      } catch {
        /* 窗口全屏失败时仍保留页面内覆盖层 */
      }
      return
    }
    try {
      if (next) await stageRef.current?.requestFullscreen()
      else if (document.fullscreenElement) await document.exitFullscreen()
    } catch {
      /* 浏览器拒绝全屏时保持窗口内展示 */
    }
  }, [])

  useEffect(() => {
    document.body.classList.toggle('rayspeak-theater', theater)
    return () => document.body.classList.remove('rayspeak-theater')
  }, [theater])

  useEffect(() => {
    if (!theater) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      void setFullscreenMode(false)
    }
    const onFullscreenChange = () => {
      if (!document.fullscreenElement) setTheater(false)
    }
    window.addEventListener('keydown', onKey)
    document.addEventListener('fullscreenchange', onFullscreenChange)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('fullscreenchange', onFullscreenChange)
    }
  }, [theater, setFullscreenMode])

  useEffect(() => {
    if (theater && !viewing && !hostLive) void setFullscreenMode(false)
  }, [theater, viewing, hostLive, setFullscreenMode])

  const updateConfig = (patch: Partial<ShareConfig>) => {
    shareConfig.update(patch)
    share.applyConfig()
  }

  /** 邀请码只带「房主地址 + 房间号 + PIN」。房间没开时没有可发的码。 */
  const inviteCodeForHost = useMemo(() => {
    // 只有自己是房主时才能发邀请码：作为观众加入别人的房间时，link.url 是对方的地址，
    // 拿它拼出来的码会把人导到我这边并不存在的房间。
    const owner =
      link.phase === 'listening' || (link.hostId !== '' && link.hostId === link.selfId)
    const url = link.url || (provider === 'relay' ? config.relayUrl : '')
    const room = link.room || share.roomCode
    if (!owner || !url || !room) return ''
    return encodeInvite({ version: 3, url, room, pin, hostName: nickname })
  }, [link.phase, link.hostId, link.selfId, link.url, link.room, provider, config.relayUrl, pin, nickname])

  const signalUrl = link.url || (provider === 'relay' ? config.relayUrl : '')
  const lanOnly = isPrivateSignalUrl(signalUrl)

  const changeMode = useCallback(
    (next: ShareMode) => {
      if (next === activeMode) return
      if (roleLocked) {
        onToast(
          hostLive || host.session
            ? '先停止当前共享，再切换角色'
            : viewing
              ? '先停止当前观看，再切换角色'
              : '当前会话还在处理中，请稍候',
        )
        return
      }
      if (inRoom) {
        setBusy('leave')
        void share
          .leaveRoom()
          .then(() => setMode(next))
          .catch(() => onToast('离开房间失败，请稍后重试'))
          .finally(() => setBusy(''))
        return
      }
      setMode(next)
    },
    [activeMode, roleLocked, hostLive, host.session, viewing, inRoom, onToast],
  )

  /**
   * 一键开始：开房间 + 采集 + 编码 + 出邀请码，全部在一次点击里完成。
   *
   * 采集是点击手势里的第一个 await（`getDisplayMedia` 必须在手势内调用），
   * 系统选择器会紧接着弹出，用户挑整屏或某个窗口。共享中再点一次就是「换画面」：
   * 重新过一次选择器，新轨道 replaceTrack 进现有连接，观众不会断。
   */
  const startShare = async () => {
    if (!canStart || busy === 'start') return
    setBusy('start')
    try {
      const failure = await share.startShare(config.quality, {
        degradation: config.degradation,
        pin,
      })
      if (failure) {
        if (needsFailureHelp(failure)) setFailureOpen(true)
        else onToast(failure.message)
        return
      }
      // 房间是这一步里才开的：邀请码必须用开房之后的最新状态拼，不能用渲染时的旧值。
      const snapshot = share.getSnapshot()
      const session = snapshot.host.session
      const url = snapshot.link.url || (provider === 'relay' ? config.relayUrl : '')
      const room = snapshot.link.room || share.roomCode
      const code = url && room ? encodeInvite({ version: 3, url, room, pin, hostName: nickname }) : ''
      if (session && code && onAnnounceShare && config.announceInChat) {
        onAnnounceShare(
          `我在共享屏幕（${session.sourceName.slice(0, 40)}）。点下面的「共享」加入观看。 ${code}`,
        )
      }
      if (code) {
        try {
          await navigator.clipboard.writeText(code)
          onToast(
            isPrivateSignalUrl(url)
              ? '已开始共享，邀请码已复制（内网地址：只有同一局域网的朋友能连上）'
              : '已开始共享，邀请码已复制，外地朋友直接粘贴即可加入',
          )
        } catch {
          onToast('已开始共享，邀请码在右侧控制台里')
        }
      }
    } finally {
      setBusy('')
    }
  }

  const copyInvite = async (): Promise<boolean> => {
    if (!inviteCodeForHost) {
      onToast('还没有邀请码：先开始共享，房间会自动打开')
      return false
    }
    try {
      await navigator.clipboard.writeText(inviteCodeForHost)
      // 内网地址发出去，对方大概率连不上还以为是软件坏了——复制时就提醒。
      onToast(
        lanOnly
          ? '邀请码已复制，但里面是内网地址：只有同一局域网的朋友能连上，跨网络请到「连接与高级设置」切换公网中继'
          : '邀请码已复制，发给好友即可',
      )
      return true
    } catch {
      onToast('剪贴板不可用，请展开下方的「手动复制邀请码」')
      return false
    }
  }

  const joinByCode = () => {
    const decoded = findShareInvite(inviteCode)
    if (!decoded) {
      onToast('没有找到有效的 RS3 共享邀请码（整段聊天消息也可以直接粘贴）')
      return
    }
    setInviteCode('')
    void joinRoom(decoded)
  }

  const pasteInvite = async () => {
    try {
      const text = await navigator.clipboard.readText()
      const parsed = findShareInvite(text)
      if (!parsed) {
        onToast('剪贴板里没有找到有效的 RS3 共享邀请码')
        return
      }
      setInviteCode(encodeInvite(parsed))
      inviteInputRef.current?.focus()
    } catch {
      onToast('无法读取剪贴板，请点输入框手动粘贴')
    }
  }

  const focusJoinInput = useCallback(() => {
    inviteInputRef.current?.focus()
  }, [])

  const watch = async (session: (typeof state.remote)[number]) => {
    setBusy(`watch:${session.sid}`)
    try {
      const failure = await share.watch(session, pin)
      if (failure) {
        if (needsFailureHelp(failure)) setFailureOpen(true)
        else onToast(failure.message)
      }
    } finally {
      setBusy('')
    }
  }

  const applyQuality = (next: ShareQuality) => {
    if (host.phase === 'live') void share.updateQuality(next)
    else share.setQuality(next)
  }

  /**
   * 换画面：共享中重新过一次系统选择器，新轨道 `replaceTrack` 进现有连接，
   * 协商与编码器都不动，观众不会断。
   */
  const switchPicture = () => {
    if (host.phase !== 'live') return
    setBusy('source')
    void share
      .switchSource()
      .then((failure) => {
        if (failure) onToast(failure.message)
      })
      .finally(() => setBusy(''))
  }

  const handlePlayBlocked = useCallback(() => share.markViewerNeedsPlay(), [])
  const handleViewerPlay = useCallback(() => {
    share.confirmViewerPlayback()
    const video = stageRef.current?.querySelector('video')
    if (video) void video.play().catch(() => share.markViewerNeedsPlay())
  }, [])
  const handleViewerPause = useCallback(() => share.toggleViewerPause(), [])
  const closeDrawer = useCallback(() => setDrawerOpen(false), [])

  const failure = host.failure ?? viewer.failure
  const notice = host.audioError && dismissedNotice !== host.audioError ? host.audioError : null
  const lobbyShare = state.remote[0] ?? null
  const viewerSession = state.remote.find((item) => item.sid === viewer.sid) ?? null

  return (
    <div className={`sr-page${theater ? ' is-theater' : ''}`}>
      <StudioHeader
        channelName={channelName}
        provider={provider}
        link={link}
        lanOnly={lanOnly}
        mode={activeMode}
        hostLive={hostLive}
        hostPaused={host.paused}
        viewerActive={viewing}
        roleLocked={roleLocked}
        onMode={changeMode}
        onOpenSettings={() => setDrawerOpen(true)}
      />

      <div className="sr-layout">
        <main className="sr-main">
          <StudioCanvas
            host={host}
            viewer={viewer}
            viewerHasAudio={viewerSession?.hasAudio ?? false}
            mode={activeMode}
            inRoom={inRoom}
            remoteCount={state.remote.length}
            lobbyShare={lobbyShare}
            busy={busy}
            canStart={canStart}
            environmentLabel={environmentLabel}
            theater={theater}
            stageRef={stageRef}
            onStart={() => void startShare()}
            onPlayBlocked={handlePlayBlocked}
            onPlay={handleViewerPlay}
            onToggleViewerPause={handleViewerPause}
            onExitView={() => void share.resetViewer()}
            onPauseShare={() => share.pauseShare()}
            onResumeShare={() => share.resumeShare()}
            onStopShare={() => void share.stopShare()}
            onSwitchPicture={switchPicture}
            onToggleFullscreen={() => void setFullscreenMode(!theater)}
            onToggleAudio={() => share.toggleViewerAudio()}
            onStopWatching={() => void share.stopWatching()}
            onPasteInvite={() => void pasteInvite()}
            onFocusJoin={focusJoinInput}
            onWatchLobby={() => {
              if (lobbyShare) void watch(lobbyShare)
            }}
            onRefresh={() => share.requestShares(true)}
          />

          {notice && (
            <div className="sr-audio-alert" role="status">
              <TriangleAlert size={15} strokeWidth={2} />
              <span>画面仍在继续，但这台电脑的系统声音没有开启：{notice}</span>
              <button
                type="button"
                className="sr-mini-icon-btn"
                aria-label="关闭声音提醒"
                onClick={() => setDismissedNotice(notice)}
              >
                <X size={14} strokeWidth={2} />
              </button>
            </div>
          )}

          <StudioNowbar
            host={host}
            viewer={viewer}
            mode={activeMode}
            config={config}
            link={link}
            viewerSession={viewerSession}
            inRoom={inRoom}
            remoteCount={state.remote.length}
          />
        </main>

        <aside
          className={`sr-console is-${activeMode}`}
          aria-label={activeMode === 'host' ? '共享控制台' : '观看控制台'}
        >
          {activeMode === 'host' ? (
            <HostConsole
              host={host}
              link={link}
              config={config}
              busy={busy}
              pin={pin}
              inviteCode={inviteCodeForHost}
              lanOnly={lanOnly}
              canStart={canStart}
              disabledHint={disabledHint}
              onStart={() => void startShare()}
              onCopyInvite={copyInvite}
              onChangeQuality={applyQuality}
              onLeaveRoom={() => void share.leaveRoom()}
            />
          ) : (
            <ViewerConsole
              viewer={viewer}
              link={link}
              provider={provider}
              remote={state.remote}
              peers={roomPeers}
              nickname={nickname}
              busy={busy}
              inviteCode={inviteCode}
              inputRef={inviteInputRef}
              onInviteCodeChange={setInviteCode}
              onJoinByCode={joinByCode}
              onPasteInvite={() => void pasteInvite()}
              onWatch={(session) => void watch(session)}
              onLeaveRoom={() => void share.leaveRoom()}
              onRefresh={() => share.requestShares(true)}
            />
          )}
        </aside>
      </div>

      {drawerOpen && (
        <ShareAdvancedDrawer
          config={config}
          provider={provider}
          locked={locked}
          pin={pin}
          link={link}
          host={host}
          viewer={viewer}
          logs={state.logs}
          onPin={setPin}
          onProvider={(next) => {
            if (!share.setProvider(next)) {
              onToast('正在共享或观看中，先停止再切换信令方式')
            }
          }}
          onUpdateConfig={updateConfig}
          onRefreshLink={() => void share.refreshLink()}
          onCopyLogs={() => {
            void navigator.clipboard
              ?.writeText(state.logs.join('\n'))
              .then(() => onToast('日志已复制'))
              .catch(() => onToast('复制失败'))
          }}
          onClose={closeDrawer}
        />
      )}

      {failureOpen && failure && (
        <FailureDialog
          failure={failure}
          onClose={() => setFailureOpen(false)}
          onCopy={(text) => {
            void navigator.clipboard.writeText(text).then(
              () => onToast('已复制排障代码'),
              () => onToast('复制失败'),
            )
          }}
        />
      )}
    </div>
  )
}
