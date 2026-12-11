import { Eye, MonitorUp, SlidersHorizontal } from 'lucide-react'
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
import { limitationText } from '../share/encode'
import { screenBitrate } from '../share/quality'
import { hostStatus, pathLabel, providerLabel, viewerStatus } from '../share/status'
import type { ShareQuality, ShareSessionInfo, SourceKind } from '../share/types'
import { decodeInvite, encodeInvite, type ShareInvite } from '../screenShareInvite'
import { FailureDialog } from './share/FailureDialog'
import { HostPanel } from './share/HostPanel'
import { NoticeBar } from './share/NoticeBar'
import { ShareAdvancedDrawer } from './share/ShareAdvancedDrawer'
import { ShareControls } from './share/ShareControls'
import { ShareStage } from './share/ShareStage'
import { StatusPill } from './share/StatusPill'
import { ViewerPanel } from './share/ViewerPanel'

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

type Mode = 'host' | 'viewer'

/**
 * 屏幕共享页。
 *
 * 结构按「我要做什么」分两种模式，而不是把房主与观众的控件混在一页：
 * - **我要共享**：画质 → 开始共享（一键：自动开房间 + 采集 + 出邀请码）→ 邀请码与观众；
 * - **我要观看**：粘贴邀请码 → 加入房间 → 列表里点观看。
 *
 * 信令方式、中继、PIN、STUN/TURN、诊断全部收进右上角「高级设置」：它们是配一次就不动的
 * 东西，摆在主流程里只会让人不知道该先点哪个。
 *
 * 性能上只启动用得到的部分：进页面才初始化控制面，共享模式下才枚举显示器，
 * 抽屉与诊断面板按需渲染（诊断面板是懒加载的独立 chunk）。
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

  const [mode, setMode] = useState<Mode>('host')
  const [busy, setBusy] = useState('')
  const [pin, setPin] = useState('')
  const [inviteCode, setInviteCode] = useState('')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [failureOpen, setFailureOpen] = useState(false)
  const [theater, setTheater] = useState(false)
  const [noticeDismissed, setNoticeDismissed] = useState(false)
  /** 采集哪块显示器（DXGI 输出序号）；undefined = 第一块已连接桌面的 */
  const [output, setOutput] = useState<number | undefined>(undefined)
  /** 采集整个屏幕还是某个窗口 */
  const [kind, setKind] = useState<SourceKind>('monitor')
  /** 采集哪个窗口（HWND 十进制字符串）；undefined = 列表里的第一个 */
  const [windowId, setWindowId] = useState<string | undefined>(undefined)
  const [windowsLoading, setWindowsLoading] = useState(false)
  const stageRef = useRef<HTMLDivElement>(null)

  const peers = useMemo(() => state.peers.filter((peer) => !peer.me), [state.peers])
  const starting = host.phase === 'starting'
  const canStart = isTauri && !demoMode && !starting
  const disabledHint = !isTauri
    ? '屏幕共享只在桌面版可用（浏览器演示模式没有硬件采集）。'
    : demoMode
      ? '演示模式下不会真的采集屏幕。'
      : ''

  // 控制面按需启动：只有这个页面挂载时才初始化（事件监听 + 房间内状态轮询）。
  useEffect(() => {
    share.setNickname(nickname)
    void share.init()
  }, [nickname])

  // 显示器列表只有「我要共享」才需要：观众模式下枚举 DXGI 纯属浪费。
  useEffect(() => {
    if (mode !== 'host') return
    void share.refreshSources()
  }, [mode])

  /** 窗口枚举要遍历全部顶层窗口，比枚举输出贵：只在真的选了「窗口」时才做。 */
  const refreshWindows = useCallback(async () => {
    setWindowsLoading(true)
    try {
      const list = await share.refreshWindows()
      setWindowId((current) =>
        current && list.some((item) => item.id === `window:${current}`)
          ? current
          : list[0]?.id.replace('window:', ''),
      )
      return list
    } finally {
      setWindowsLoading(false)
    }
  }, [])

  useEffect(() => {
    if (mode !== 'host' || kind !== 'window') return
    void refreshWindows()
  }, [mode, kind, refreshWindows])

  // 谁在活动就自动切到对应模式：点了「开始共享」或「观看」后不用自己再切页签。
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
    if (theater && viewer.stage === 'idle' && !host.session) void setFullscreenMode(false)
  }, [theater, viewer.stage, host.session, setFullscreenMode])

  const updateConfig = (patch: Partial<ShareConfig>) => {
    shareConfig.update(patch)
    share.applyConfig()
  }

  /** 邀请码只带「房主地址 + 房间号 + PIN」。房间没开时没有可发的码。 */
  const inviteCodeForHost = useMemo(() => {
    // 只有自己是房主时才能发邀请码：作为观众加入别人的房间时，link.url 是对方的地址，
    // 拿它拼出来的码会把人导到我这边并不存在的房间。
    const owner = link.phase === 'listening' || (link.hostId !== '' && link.hostId === link.selfId)
    const url = link.url || (provider === 'relay' ? config.relayUrl : '')
    const room = link.room || share.roomCode
    if (!owner || !url || !room) return ''
    return encodeInvite({ version: 3, url, room, pin, hostName: nickname })
  }, [link.phase, link.hostId, link.selfId, link.url, link.room, provider, config.relayUrl, pin, nickname])

  const signalUrl = link.url || (provider === 'relay' ? config.relayUrl : '')
  const lanOnly = isPrivateSignalUrl(signalUrl)

  /** 一键开始：开房间 + 采集 + 编码 + 出邀请码，全部在一次点击里完成。 */
  const startShare = async () => {
    if (kind === 'window' && !windowId) {
      onToast('没有选中窗口：先在「指定窗口」里挑一个，或切回「整个屏幕」')
      return
    }
    setBusy('start')
    try {
      const failure = await share.startShare(config.quality, {
        degradation: config.degradation,
        pin,
        ...(kind === 'window' ? { window: windowId } : { output }),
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
          onToast('已开始共享，邀请码在左侧面板里')
        }
      }
    } finally {
      setBusy('')
    }
  }

  const copyInvite = async () => {
    if (!inviteCodeForHost) {
      onToast('还没有邀请码：先开始共享，房间会自动打开')
      return
    }
    try {
      await navigator.clipboard.writeText(inviteCodeForHost)
      // 内网地址发出去，对方大概率连不上还以为是软件坏了——复制时就提醒。
      onToast(
        lanOnly
          ? '邀请码已复制，但里面是内网地址：只有同一局域网的朋友能连上，跨网络请到「高级设置」把信令方式切回「公网中继」'
          : '邀请码已复制，发给好友即可',
      )
    } catch {
      onToast('剪贴板不可用，请手动复制左侧的邀请码')
    }
  }

  const joinByCode = () => {
    const decoded = decodeInvite(inviteCode)
    if (!decoded) {
      onToast('邀请码无效（只支持 RS3 开头的邀请码）')
      return
    }
    setInviteCode('')
    void joinRoom(decoded)
  }

  const watch = async (session: ShareSessionInfo) => {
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

  /** 换显示器：共享中直接热切换，否则留给下一次开始共享。 */
  const applyOutput = (next: number) => {
    setOutput(next)
    if (host.phase === 'live') void share.switchSource({ output: next })
  }

  /** 换窗口：共享中由下面的 effect 统一热切换（声音目标一起换）。 */
  const applyWindow = (hwnd: string) => setWindowId(hwnd)

  /** 屏幕 ↔ 窗口：共享中热切换，观众不用重连。 */
  const applyKind = (next: SourceKind) => {
    if (next === kind) return
    setKind(next)
    // 切回屏幕：直接热切换（没选过显示器时由 host 侧补第一块已连接桌面的屏）。
    if (next === 'monitor' && host.phase === 'live') void share.switchSource({ output })
  }

  /**
   * 窗口来源的切换统一走这里：切到「窗口」后列表可能还没枚举回来，
   * 等选中的 HWND 到位再切，避免「点了没反应」。
   */
  useEffect(() => {
    if (mode !== 'host' || kind !== 'window' || host.phase !== 'live') return
    if (!windowId) return
    if (host.source?.kind === 'window' && host.source.id === `window:${windowId}`) return
    void share.switchSource({ window: windowId })
  }, [mode, kind, windowId, host.phase, host.source])


  const handlePlayBlocked = useCallback(() => share.markViewerNeedsPlay(), [])
  const handleViewerPlay = useCallback(() => {
    share.confirmViewerPlayback()
    const video = stageRef.current?.querySelector('video')
    if (video) void video.play().catch(() => share.markViewerNeedsPlay())
  }, [])
  const handleViewerPause = useCallback(() => share.toggleViewerPause(), [])

  const failure = host.failure ?? viewer.failure
  const encode = host.encode
  const encodeMbps = encode ? encode.bitrateKbps / 1000 : 0
  const capMbps = screenBitrate(config.quality, 0, host.stats?.width ?? 0, host.stats?.height ?? 0) / 1_000_000
  const locked = Boolean(host.session) || Boolean(viewer.sid)

  return (
    <div className="share-page">
      <header className="share-top">
        <div className="share-top-title">
          <h2>屏幕共享</h2>
          <span>{channelName}</span>
        </div>
        <div className="share-modes" role="tablist" aria-label="共享模式">
          <button
            role="tab"
            aria-selected={mode === 'host'}
            className={mode === 'host' ? 'active' : ''}
            onClick={() => setMode('host')}
          >
            <MonitorUp size={13} /> 我要共享
            {host.session && <i className="share-mode-dot is-live" />}
          </button>
          <button
            role="tab"
            aria-selected={mode === 'viewer'}
            className={mode === 'viewer' ? 'active' : ''}
            onClick={() => setMode('viewer')}
          >
            <Eye size={13} /> 我要观看
            {viewer.stage !== 'idle' && <i className="share-mode-dot is-live" />}
          </button>
        </div>
        <button className="ghost-btn" onClick={() => setDrawerOpen(true)}>
          <SlidersHorizontal size={13} /> 高级设置
        </button>
      </header>

      <aside className="share-side">
        {mode === 'host' ? (
          <HostPanel
            host={host}
            link={link}
            provider={provider}
            config={config}
            sources={state.sources}
            windows={state.windows}
            kind={kind}
            output={output}
            windowId={windowId ? `window:${windowId}` : undefined}
            windowsLoading={windowsLoading}
            busy={busy}
            inviteCode={inviteCodeForHost}
            lanOnly={lanOnly}
            canStart={canStart}
            disabledHint={disabledHint}
            onStart={() => void startShare()}
            onStop={() => void share.stopShare()}
            onCopyInvite={() => void copyInvite()}
            onChangeQuality={applyQuality}
            onChangeKind={applyKind}
            onChangeOutput={applyOutput}
            onChangeWindow={applyWindow}
            onRefreshWindows={() => void refreshWindows()}
            onLeaveRoom={() => void share.leaveRoom()}
          />
        ) : (
          <ViewerPanel
            viewer={viewer}
            link={link}
            provider={provider}
            remote={state.remote}
            peers={peers}
            nickname={nickname}
            busy={busy}
            inviteCode={inviteCode}
            onInviteCodeChange={setInviteCode}
            onJoinByCode={joinByCode}
            onWatch={(session) => void watch(session)}
            onStopWatching={() => void share.stopWatching()}
            onLeaveRoom={() => void share.leaveRoom()}
            onRefresh={() => share.requestShares(true)}
          />
        )}
      </aside>

      <main className="share-main">
        <div
          ref={stageRef}
          className={theater ? 'share-stage-shell is-theater' : 'share-stage-shell'}
        >
          <ShareStage
            host={host}
            viewer={viewer}
            mode={mode}
            canStart={canStart}
            disabledHint={disabledHint}
            onStart={() => void startShare()}
            onPlayBlocked={handlePlayBlocked}
            onPlay={handleViewerPlay}
            onTogglePause={handleViewerPause}
            onExitView={() => void share.resetViewer()}
          />
        </div>

        <div className="share-status-row">
          {mode === 'host' && <StatusPill status={hostStatus(host)} />}
          {viewer.stage !== 'idle' && <StatusPill status={viewerStatus(viewer)} />}
          {/* 信令通道常驻显示：用户最关心「异地能不能连」，这一格直接回答。 */}
          {(link.phase === 'ready' || link.phase === 'listening') && (
            <span className="share-status-detail">
              信令 {providerLabel(provider)}
              {lanOnly ? ' · 仅局域网' : ' · 跨网络可用'}
            </span>
          )}
          {host.phase === 'live' && (
            <span className="share-status-detail">
              {host.stats
                ? `${host.stats.width}×${host.stats.height} · 源 ${host.stats.fps}fps`
                : '正在读取采集参数…'}
              {encode
                ? ` · 编码 ${encode.fps}fps${encode.width ? ` ${encode.width}×${encode.height}` : ''}${encode.codec ? ` ${encode.codec}` : ''}${
                    encodeMbps > 0 ? ` ${encodeMbps.toFixed(1)}Mbps` : ''
                  }${
                    encode.limitation !== 'none'
                      ? `（${limitationText(encode.limitation, encode.bitrateKbps, capMbps, encode.availableKbps, encode.resolutionChanges)}）`
                      : ''
                  }`
                : ''}
            </span>
          )}
          {viewer.transport && viewer.stage === 'playing' && (
            <span className="share-status-detail">
              画面 {pathLabel(viewer.transport.path)} · {viewer.transport.rttMs}ms ·{' '}
              {viewer.transport.lostPercent}% 丢包
            </span>
          )}
        </div>

        <NoticeBar
          notice={
            host.audioError && !noticeDismissed
              ? { tone: 'warn', text: `系统声音不可用：${host.audioError}`, at: Date.now() }
              : null
          }
          onDismiss={() => setNoticeDismissed(true)}
        />

        <ShareControls
          host={host}
          viewer={viewer}
          quality={config.quality}
          fullscreen={theater}
          onPause={() => share.pauseShare()}
          onResume={() => share.resumeShare()}
          onStop={() => void share.stopShare()}
          onStopWatching={() => void share.stopWatching()}
          onToggleAudio={() => share.toggleViewerAudio()}
          onTogglePause={() => share.toggleViewerPause()}
          onToggleFullscreen={() => void setFullscreenMode(!theater)}
        />
      </main>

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
          onClose={() => setDrawerOpen(false)}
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
