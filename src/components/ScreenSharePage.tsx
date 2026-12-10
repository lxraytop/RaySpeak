import {
  Activity,
  ClipboardPaste,
  Copy,
  Eye,
  Gauge,
  Link2,
  Loader2,
  Lock,
  Monitor,
  RefreshCw,
  Server,
  Share2,
  Signal,
  Users,
  X,
} from 'lucide-react'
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
import {
  DEFAULT_CONFIG,
  hasTurn,
  iceServers,
  isPrivateSignalUrl,
  isStunUrl,
  isTurnUrl,
  shareConfig,
  type ShareConfig,
} from '../share/config'
import { needsFailureHelp } from '../share/failure'
import { limitationText } from '../share/encode'
import { gradeTransport, resolutionLabel, screenBitrate } from '../share/quality'
import { hostStatus, linkStatus, pathLabel, providerLabel, viewerStatus } from '../share/status'
import type { ShareQuality, ShareSessionInfo } from '../share/types'
import { decodeInvite, encodeInvite, type ShareInvite } from '../screenShareInvite'
import { FailureDialog } from './share/FailureDialog'
import { NoticeBar } from './share/NoticeBar'
import { ShareControls } from './share/ShareControls'
import { ShareSettings } from './share/ShareSettings'
import { ShareStage } from './share/ShareStage'
import { StatusPill } from './share/StatusPill'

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

function logLevel(line: string): 'error' | 'warn' | 'info' {
  if (/\b(error|fatal|panic|failed)\b|失败|错误|异常/i.test(line)) return 'error'
  if (/\b(warn|warning)\b|警告|超时|重连/i.test(line)) return 'warn'
  return 'info'
}

export function ScreenSharePage({
  channelName,
  nickname,
  demoMode,
  invite,
  onJoinInvite,
  onInviteApplied,
  onAnnounceShare,
  onToast,
}: Props) {
  const state = useSyncExternalStore(share.subscribe, share.getSnapshot)
  const config = useSyncExternalStore(shareConfig.subscribe, shareConfig.get)
  const { link, host, viewer, provider } = state
  const [noticeDismissed, setNoticeDismissed] = useState(false)

  const [pin, setPin] = useState('')
  const [inviteCode, setInviteCode] = useState('')
  const [shareCode, setShareCode] = useState('')
  const [busy, setBusy] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [failureOpen, setFailureOpen] = useState(false)
  const [theater, setTheater] = useState(false)
  /** 采集哪块显示器（DXGI 输出序号）；undefined = 第一块已连接桌面的 */
  const [output, setOutput] = useState<number | undefined>(undefined)
  const [relayDraft, setRelayDraft] = useState(config.relayUrl)
  const [roomDraft, setRoomDraft] = useState(config.relayRoom)
  const stageRef = useRef<HTMLDivElement>(null)

  // 房间就绪 = 信令可用：房主只要监听着端口就算就绪（`listening`），观众要真正进房（`ready`）。
  // 这里**不能**再加 `host.phase !== 'idle'`：刚开好房间时 host 本来就是 idle，
  // 那样按钮永远是禁用的，用户会卡在「还不能开始共享」。
  const ready = link.phase === 'ready' || link.phase === 'listening'
  const serving = link.phase === 'ready' || link.phase === 'listening'
  const peers = useMemo(() => state.peers.filter((peer) => !peer.me), [state.peers])
  const logErrors = state.logs.filter((line) => logLevel(line) === 'error').length
  const logWarnings = state.logs.filter((line) => logLevel(line) === 'warn').length
  const encode = host.encode
  const encodeMbps = encode ? encode.bitrateKbps / 1000 : 0
  const capMbps = screenBitrate(config.quality, 0, host.stats?.width ?? 0, host.stats?.height ?? 0) / 1_000_000
  // 共享不再依赖 TeamSpeak 频道：房间是本机的信令服务，未连服务器也能用。
  const startDisabled = !isTauri || demoMode || host.phase === 'starting'

  useEffect(() => {
    void share.init()
  }, [])

  // 显示器列表由 Rust 侧枚举（DXGI 输出），进页面拉一次就够。
  useEffect(() => {
    void share.refreshSources()
  }, [])

  useEffect(() => {
    setRelayDraft(config.relayUrl)
    setRoomDraft(config.relayRoom)
  }, [config.relayUrl, config.relayRoom])

  // 邀请码只带「房主地址 + 房间号 + PIN」：进页后直接加入那个房间。
  useEffect(() => {
    if (!invite) return
    setPin(invite.pin)
    void (async () => {
      const failure = await share.joinRoom({
        url: invite.url,
        room: invite.room,
        pin: invite.pin,
        name: nickname,
      })
      if (failure) {
        onToast(failure.message)
        return
      }
      onToast(`已加入房间 ${invite.room}，正在询问共享列表`)
      window.setTimeout(() => share.requestShares(true), 400)
    })()
    onInviteApplied()
  }, [invite, nickname, onInviteApplied, onToast])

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
  }, [theater, viewer.sid, host.session, setFullscreenMode])

  const updateConfig = (patch: Partial<ShareConfig>) => {
    shareConfig.update(patch)
    share.applyConfig()
  }

  const buildInvite = () => {
    const url = link.url || (provider === 'relay' ? config.relayUrl : '')
    const room = link.room || share.roomCode
    if (!url || !room) return ''
    return encodeInvite({ version: 3, url, room, pin, hostName: nickname })
  }

  /**
   * 开始或切换共享。
   *
   * 采集来源是 DXGI 显示器输出：粒度就是显示器，没有「选窗口」。
   * 多显示器时在设置里选；共享中换显示器会重建采集与编码器，观众不用重连。
   */
  const startOrSwitch = async () => {
    setSettingsOpen(false)
    setBusy('source')
    try {
      if (host.phase === 'live') {
        const failure = await share.switchSource(output)
        if (failure) onToast(failure.message)
        return
      }
      const failure = await share.startShare(config.quality, {
        degradation: config.degradation,
        pin,
        output,
      })
      if (failure) {
        if (needsFailureHelp(failure)) setFailureOpen(true)
        else onToast(failure.message)
        return
      }
      const session = share.getSnapshot().host.session
      const code = buildInvite()
      if (session && code && onAnnounceShare && config.announceInChat) {
        onAnnounceShare(
          `我在共享屏幕（${session.sourceName.slice(0, 40)}）。点下面的「共享」加入观看。 ${code}`,
        )
      }
    } finally {
      setBusy('')
    }
  }

  /** 手动开房间（房主身份）。分享时会自动调用，这里给「先开房再等好友」的场景。 */
  const openRoom = async () => {
    setBusy('room')
    try {
      const failure = await share.openRoom(pin)
      if (failure) {
        if (needsFailureHelp(failure)) setFailureOpen(true)
        else onToast(failure.message)
        return
      }
      onToast(`房间已就绪：${share.roomCode}`)
    } finally {
      setBusy('')
    }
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

  const copyInvite = async () => {
    const code = buildInvite()
    if (!code) {
      onToast('请先进入一个真实语音频道')
      return
    }
    setShareCode(code)
    try {
      await navigator.clipboard.writeText(code)
      // 内网地址发出去，对方大概率连不上还以为是软件坏了——复制时就提醒。
      onToast(
        lanOnly
          ? '邀请码已复制，但里面是内网地址：只有同一局域网的朋友能连上，跨网络请先切到「自建中继」'
          : '邀请码已复制，发给好友即可',
      )
    } catch {
      onToast('剪贴板不可用，请手动复制下方邀请码')
    }
  }

  const joinByCode = () => {
    const decoded = decodeInvite(inviteCode)
    if (!decoded) {
      onToast('邀请码无效（只支持 RS3 开头的邀请码）')
      return
    }
    setInviteCode('')
    onJoinInvite(decoded)
  }

  const applyQuality = (next: ShareQuality) => {
    if (host.phase === 'live') {
      void share.updateQuality(next)
      return
    }
    share.setQuality(next)
  }

  /** 换显示器：共享中直接热切换，否则留给下一次开始共享。 */
  const applyOutput = (next: number) => {
    setOutput(next)
    if (host.phase === 'live') void share.switchSource(next)
  }

  const handlePlayBlocked = useCallback(() => share.markViewerNeedsPlay(), [])
  const handleViewerPlay = useCallback(() => {
    share.confirmViewerPlayback()
    const video = stageRef.current?.querySelector('video')
    if (video) void video.play().catch(() => share.markViewerNeedsPlay())
  }, [])
  const handleViewerPause = useCallback(() => share.toggleViewerPause(), [])

  const failure = host.failure ?? viewer.failure
  const iceList = iceServers(config)
  // 邀请码里的信令地址：房主自带服务是内网 IP，跨网络必断；中继地址才是公网可达的。
  const signalUrl = link.url || (provider === 'relay' ? config.relayUrl : '')
  const lanOnly = isPrivateSignalUrl(signalUrl)
  const turnReady = hasTurn(config)

  return (
    <div className="share-page">
      <aside className="share-side">
        <header className="share-side-head">
          <div>
            <h2>屏幕共享</h2>
            <p>
              {channelName}
              {link.room ? ` · 房间 ${link.room}` : ' · 还没有房间'}
            </p>
          </div>
          <StatusPill status={linkStatus(link, provider)} />
        </header>

        <section className="share-card">
          <div className="share-card-title">
            <Link2 size={14} strokeWidth={2} />
            房间
            <span className="share-count">{providerLabel(provider)}</span>
          </div>
          <div className="share-provider" role="radiogroup" aria-label="信令方式">
            <label className={provider === 'local' ? 'selected' : ''}>
              <input
                type="radio"
                name="share-provider"
                checked={provider === 'local'}
                onChange={() => share.setProvider('local')}
              />
              <b>本机信令（自带服务端）</b>
              <span>房主一开就监听端口，好友用邀请码直连，不需要额外部署</span>
            </label>
            <label className={provider === 'relay' ? 'selected' : ''}>
              <input
                type="radio"
                name="share-provider"
                checked={provider === 'relay'}
                onChange={() => share.setProvider('relay')}
              />
              <b>自建中继</b>
              <span>跨网络时把邀请码里的地址换成一个可访问的 WebSocket 中继</span>
            </label>
          </div>

          {provider === 'relay' && (
            <div className="share-relay-form">
              <label>
                <span>中继地址</span>
                <input
                  value={relayDraft}
                  placeholder="wss://share.example.com:7980"
                  onChange={(event) => setRelayDraft(event.target.value)}
                  onBlur={() => updateConfig({ relayUrl: relayDraft.trim() })}
                />
              </label>
              <label>
                <span>房间名（留空自动生成）</span>
                <input
                  value={roomDraft}
                  placeholder="例如 FAMILY-1"
                  onChange={(event) => setRoomDraft(event.target.value)}
                  onBlur={() => updateConfig({ relayRoom: roomDraft.trim() })}
                />
              </label>
            </div>
          )}

          <div className="share-link-grid">
            <div>
              <span>房间号</span>
              <b>{link.room || share.roomCode || '—'}</b>
            </div>
            <div>
              <span>
                地址
                {lanOnly && <i className="share-lan-tag">仅局域网</i>}
              </span>
              <b title={link.url || ''}>
                {/* 端口前塞一个零宽空格：窄卡片里优先在「:7980」前换行，而不是把端口数字劈成两半 */}
                {link.url ? link.url.replace(/(:\d+)$/, '\u200B$1') : '未开始'}
              </b>
            </div>
            <div>
              <span>成员</span>
              <b>{state.link.peers.length}</b>
            </div>
            <div>
              <span>状态</span>
              <b>{linkStatus(link, provider).label}</b>
            </div>
          </div>

          <div className="share-card-actions">
            <button
              className="ghost-btn"
              disabled={busy === 'room'}
              onClick={() => void openRoom()}
            >
              {busy === 'room' ? <Loader2 size={13} className="spin" /> : <Server size={13} />}
              {link.phase === 'ready' || link.phase === 'listening' ? '重开房间' : '开房间'}
            </button>
            <button className="ghost-btn" onClick={() => void share.leaveRoom()}>
              <X size={13} /> 离开房间
            </button>
            <button className="ghost-btn" onClick={() => void copyInvite()}>
              <Copy size={13} /> 复制邀请码
            </button>
          </div>
          {link.error && <p className="share-error">{link.error}</p>}
          <p className="share-hint">
            信令只负责「谁在共享、能不能加入、SDP 怎么换」，走 WebSocket；
            画面仍是 WebRTC 点对点，不经过这台服务端。
          </p>
          {lanOnly && (
            <p className="share-hint share-hint-warn">
              <b>这个地址只有同一局域网的朋友能连上。</b>
              外地朋友会卡在「加入房间」这一步，连不上房间。跨网络请把「信令方式」切到
              <b>自建中继</b>，并在下方 ICE 里填一个 TURN 地址兜底。
            </p>
          )}
        </section>

        <section className="share-card">
          <div className="share-card-title">
            <Share2 size={14} strokeWidth={2} />
            正在共享
            <span className="share-count">{state.remote.length + (host.session ? 1 : 0)}</span>
          </div>
          {!host.session && state.remote.length === 0 ? (
            <p className="share-hint">
              {serving ? '还没有人共享屏幕。在右侧选好来源即可开始。' : '先点「开房间」，再在右侧选择画面。'}
            </p>
          ) : (
            <ul className="share-shares">
              {host.session && (
                <li className="mine">
                  <div>
                    <b>我的共享</b>
                    <span>
                      {host.session.sourceName} · {resolutionLabel(host.session.quality.resolution)} ·{' '}
                      {host.session.quality.frameRate}fps
                      {host.session.hasAudio ? ' · 含声音' : ''} · {host.viewers.length} 人观看
                    </span>
                  </div>
                  <StatusPill status={hostStatus(host)} />
                </li>
              )}
              {state.remote.map((session) => (
                <li key={session.sid}>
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
                  <button
                    className="ghost-btn"
                    disabled={busy === `watch:${session.sid}`}
                    onClick={() => void watch(session)}
                  >
                    {busy === `watch:${session.sid}` ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <Eye size={13} />
                    )}
                    观看
                  </button>
                </li>
              ))}
            </ul>
          )}
          {host.session && host.viewers.length > 0 && (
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
            房间成员
            <span className="share-count">{link.peers.length}</span>
          </div>
          <ul className="share-peers">
            <li className="online self">
              <span className="share-peer-dot" />
              <span className="share-peer-name">{nickname}（你）</span>
              <span className="share-peer-meta">{provider === 'relay' ? '中继' : '本机'}</span>
            </li>
            {peers.map((peer) => (
              <li key={peer.id} className="online">
                <span className="share-peer-dot" />
                <span className="share-peer-name">{peer.name || peer.id}</span>
                <span className="share-peer-meta">{peer.role === 'host' ? '房主' : '观众'}</span>
              </li>
            ))}
          </ul>
          {peers.length === 0 && (
            <p className="share-hint">
              目前只有你。把邀请码发给好友，对方加入后就会出现在这里。
            </p>
          )}
          <label className="share-pin">
            <Lock size={13} strokeWidth={2} />
            <input
              value={pin}
              maxLength={32}
              placeholder="可选：房间 PIN（双方一致）"
              onChange={(event) => setPin(event.target.value)}
            />
          </label>
          <div className="share-card-actions">
            <button className="ghost-btn" onClick={() => void copyInvite()}>
              <Copy size={13} /> 复制邀请码
            </button>
            <button className="ghost-btn" disabled={!host.session} onClick={() => share.announceNow()}>
              <Signal size={13} /> 重播通告
            </button>
            <button className="ghost-btn" onClick={() => share.requestShares(true)}>
              <RefreshCw size={13} /> 刷新列表
            </button>
          </div>
          {shareCode && (
            <input
              className="share-code"
              readOnly
              value={shareCode}
              onFocus={(event) => event.currentTarget.select()}
            />
          )}
          <details className="share-join">
            <summary>
              <ClipboardPaste size={12} /> 用邀请码加入好友的房间
            </summary>
            <div className="share-manual">
              <input
                value={inviteCode}
                placeholder="粘贴邀请码（RS3.…）"
                onChange={(event) => setInviteCode(event.target.value)}
              />
              <button className="ghost-btn" disabled={!inviteCode.trim()} onClick={joinByCode}>
                <ClipboardPaste size={13} /> 导入
              </button>
            </div>
            <p className="share-hint">
              邀请码只包含房主地址、房间号与 PIN；导入后会连到对方的信令服务。
            </p>
          </details>
          <label className="share-switch">
            <input
              type="checkbox"
              checked={config.announceInChat}
              onChange={(event) => updateConfig({ announceInChat: event.target.checked })}
            />
            <span>
              <b>开始共享时在频道里发一条消息</b>
              <i>带邀请码，方便还没打开共享页的成员一键加入。</i>
            </span>
          </label>
        </section>

        <section className="share-card">
          <div className="share-card-title">
            <Server size={14} strokeWidth={2} />
            ICE 与媒体
            <span className="share-count">{iceList.length} 个服务器</span>
          </div>
          <p className="share-hint">
            {iceList.length
              ? iceList.map((item) => String(item.urls)).join(' · ')
              : '未配置 STUN，局域网外可能无法直连'}
          </p>
          <p className={`share-hint${turnReady ? '' : ' share-hint-warn'}`}>
            {turnReady
              ? '已配置 TURN：直连打不通时会自动改走中继转发。'
              : '未配置 TURN：跨网络时一旦打洞失败（对称 NAT、UDP 被封），画面会一直停在「连接中」。'}
          </p>
          <details className="share-join" open={false}>
            <summary>
              <Gauge size={12} /> 自定义 STUN / TURN
            </summary>
            <div className="share-relay-form">
              <label>
                <span>STUN（每行一个）</span>
                <textarea
                  defaultValue={config.ice.stun.join('\n')}
                  rows={2}
                  onBlur={(event) => {
                    const stun = event.target.value
                      .split('\n')
                      .map((line) => line.trim())
                      .filter(isStunUrl)
                    updateConfig({ ice: { ...config.ice, stun: stun.length ? stun : DEFAULT_CONFIG.ice.stun } })
                  }}
                />
              </label>
              <label>
                <span>TURN（打洞失败时兜底）</span>
                <input
                  defaultValue={config.ice.turn}
                  placeholder="turn:turn.example.com:3478"
                  onBlur={(event) =>
                    updateConfig({
                      ice: {
                        ...config.ice,
                        turn: isTurnUrl(event.target.value) ? event.target.value.trim() : '',
                      },
                    })
                  }
                />
              </label>
              <label>
                <span>TURN 用户名</span>
                <input
                  defaultValue={config.ice.turnUser}
                  onBlur={(event) =>
                    updateConfig({ ice: { ...config.ice, turnUser: event.target.value.trim() } })
                  }
                />
              </label>
              <label>
                <span>TURN 密码</span>
                <input
                  type="password"
                  defaultValue={config.ice.turnPass}
                  onBlur={(event) =>
                    updateConfig({ ice: { ...config.ice, turnPass: event.target.value } })
                  }
                />
              </label>
            </div>
            <p className="share-hint">
              STUN 只负责发现公网地址；TURN 会在直连失败时转发画面。自建 Piik 站点通常两者都提供。
            </p>
          </details>
        </section>

        {!serving && (
          <section className="share-card">
            <div className="share-card-title">
              <Monitor size={14} strokeWidth={2} />
              还不能开始共享
            </div>
            <p className="share-hint">
              {provider === 'relay'
                ? '自建中继还没有连上：检查地址、端口与口令，或切回「本机信令」。'
                : '还没有开房间。点左上角「开房间」即可开始，不需要连服务器。'}
            </p>
          </section>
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
            canStart={ready && !startDisabled}
            onOpenPicker={() => void startOrSwitch()}
            onPlayBlocked={handlePlayBlocked}
            onPlay={handleViewerPlay}
            onTogglePause={handleViewerPause}
            onExitView={() => void share.stopWatching()}
          />
        </div>

        <div className="share-status-row">
          <StatusPill status={hostStatus(host)} />
          {viewer.stage !== 'idle' && <StatusPill status={viewerStatus(viewer)} />}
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
              {pathLabel(viewer.transport.path)} · {viewer.transport.rttMs}ms ·{' '}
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
          settingsOpen={settingsOpen}
          fullscreen={theater}
          onPickSource={() => void startOrSwitch()}
          onPause={() => share.pauseShare()}
          onResume={() => share.resumeShare()}
          onStop={() => void share.stopShare()}
          onStopWatching={() => void share.stopWatching()}
          onToggleAudio={() => share.toggleViewerAudio()}
          onTogglePause={() => share.toggleViewerPause()}
          onToggleSettings={() => setSettingsOpen((open) => !open)}
          onToggleFullscreen={() => void setFullscreenMode(!theater)}
        />

        {settingsOpen && (
          <ShareSettings
            quality={config.quality}
            degradation={config.degradation}
            sources={state.sources}
            output={output != null ? `output:${output}` : state.sources[0]?.id}
            disabled={host.phase === 'starting'}
            onChange={applyQuality}
            onChangeOutput={applyOutput}
            onChangeDegradation={(mode) => void share.setDegradation(mode)}
          />
        )}

        <p className="share-footnote">
          <Gauge size={12} />
          DXGI 桌面复制采集 + NVENC 硬编（H.264），Rust 侧 WebRTC 直发；控制面
          {provider === 'relay' ? '走自建中继' : '走本机信令服务'}，画面走 WebRTC
          {iceList.length > 1 ? '（STUN 直连，失败时可用 TURN 兜底）' : ''}。
        </p>

        {!demoMode && (
          <details className="share-diag">
            <summary>
              <Activity size={12} /> 连接诊断
              <span>
                {state.logs.length} 条日志
                {logErrors > 0 ? ` · ${logErrors} 错误` : ''}
                {logWarnings > 0 ? ` · ${logWarnings} 警告` : ''}
              </span>
            </summary>
            <div className="share-diag-body">
              <div className="share-diag-grid">
                <span>信令</span>
                <b>{providerLabel(provider)}</b>
                <span>房间</span>
                <b>{link.room || '—'}</b>
                <span>地址</span>
                <b title={link.url || ''}>{link.url || '—'}</b>
                <span>本机 id</span>
                <b>{link.selfId || '—'}</b>
                <span>房主</span>
                <b>{link.hostId || '—'}</b>
                <span>观众</span>
                <b>{host.viewers.length}</b>
                <span>采集方式</span>
                <b>DXGI 桌面复制 + NVENC 硬编（Rust 媒体栈）</b>
                <span>采集源</span>
                <b>
                  {host.stats
                    ? `${host.stats.width}×${host.stats.height} · ${host.stats.surface === 'monitor' ? '显示器' : host.stats.surface}`
                    : '—'}
                </b>
                <span>采集帧率</span>
                <b>{host.stats ? `${host.stats.fps}fps` : '—'}</b>
                <span>发送缩放</span>
                <b>
                  {encode && host.stats && host.stats.width > 0 && encode.width > 0
                    ? (() => {
                        const scale = encode.width / host.stats!.width
                        return scale >= 0.999
                          ? '不缩放（原画）'
                          : `${scale.toFixed(2)}× → ${encode.width}×${encode.height}`
                      })()
                    : '—'}
                </b>
                <span>编码格式</span>
                <b>{encode?.codec || '—'}</b>
                <span>编码器</span>
                <b>{encode?.encoder || '浏览器未上报'}</b>
                <span>链路重建次数</span>
                <b>{encode ? `${encode.rebuilds ?? 0} 次` : '—'}</b>
                <span>编码耗时</span>
                <b>{encode && encode.encodeMs > 0 ? `${encode.encodeMs.toFixed(1)}ms / 帧` : '—'}</b>
                <span>发送码率</span>
                <b>{encode && encode.bitrateKbps > 0 ? `${encodeMbps.toFixed(1)} / ${capMbps.toFixed(0)} Mbps` : '—'}</b>
                <span>编码器目标</span>
                <b>{encode && encode.targetKbps > 0 ? `${(encode.targetKbps / 1000).toFixed(1)} Mbps` : '—'}</b>
                <span>链路可用</span>
                <b>{encode && encode.availableKbps > 0 ? `${(encode.availableKbps / 1000).toFixed(1)} Mbps` : '—'}</b>
                <span>链路评估</span>
                <b>
                  {encode && encode.availableKbps > 0
                    ? (() => {
                        const advice = gradeTransport(
                          encode.availableKbps,
                          config.quality,
                          encode.resolutionChanges,
                          host.stats?.width ?? 0,
                          host.stats?.height ?? 0,
                        )
                        return advice ? `${advice.label}（${advice.note}）` : '—'
                      })()
                    : '—'}
                </b>
                <span>观众链路</span>
                <b>
                  {host.viewers.some((item) => item.rttMs != null)
                    ? host.viewers
                        .filter((item) => item.rttMs != null)
                        .map((item) => `${pathLabel(item.path)} · ${item.rttMs}ms`)
                        .join('，')
                    : '—'}
                </b>
                <span>观看链路</span>
                <b>
                  {viewer.transport
                    ? `${pathLabel(viewer.transport.path)} · ${viewer.transport.rttMs}ms · ${viewer.transport.lostPercent}%`
                    : '—'}
                </b>
              </div>
              <div className="share-diag-actions">
                <button className="ghost-btn" onClick={() => void share.refreshLink()}>
                  <RefreshCw size={12} /> 刷新状态
                </button>
                <button
                  className="ghost-btn"
                  onClick={() => {
                    void navigator.clipboard
                      ?.writeText(state.logs.join('\n'))
                      .then(() => onToast('日志已复制'))
                      .catch(() => onToast('复制失败'))
                  }}
                >
                  <Copy size={12} /> 复制日志
                </button>
                <button
                  className="ghost-btn"
                  onClick={() => {
                    if (host.session) {
                      onToast('请先停止共享，再断开控制面')
                      return
                    }
                    void share.setProvider('local')
                  }}
                >
                  <X size={12} /> 回到本机信令
                </button>
              </div>
              <div className="share-log">
                {state.logs.length === 0 && <div className="share-log-line">暂无日志</div>}
                {state.logs.slice(-30).map((line, index) => (
                  <div key={`${index}-${line.slice(0, 12)}`} className={`share-log-line ${logLevel(line)}`}>
                    {line}
                  </div>
                ))}
              </div>
            </div>
          </details>
        )}
      </main>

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
