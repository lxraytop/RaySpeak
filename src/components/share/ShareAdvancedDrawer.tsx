import { Activity, ChevronDown, Gauge, LockKeyhole, RadioTower, Server, X } from 'lucide-react'
import { Suspense, lazy, useEffect, useState } from 'react'
import { DEFAULT_CONFIG, isStunUrl, isTurnUrl, type ShareConfig } from '../../share/config'
import type { HostState, LinkStatus, ShareProvider, ViewerState } from '../../share/types'
import { SwitchControl } from './StudioBits'

// 诊断面板只在展开时才加载，平时不占主包体积。
const ShareDiagnostics = lazy(() => import('./ShareDiagnostics'))

/**
 * 连接与高级设置抽屉。
 *
 * 这里放的是「配一次就不动」的东西：信令、PIN、ICE、频道通告与诊断。
 * 主工作台不再重复这些低频选项，但右上角始终留着明确的入口。
 */
export function ShareAdvancedDrawer({
  config,
  provider,
  locked,
  pin,
  link,
  host,
  viewer,
  logs,
  onPin,
  onProvider,
  onUpdateConfig,
  onRefreshLink,
  onCopyLogs,
  onClose,
}: {
  config: ShareConfig
  provider: ShareProvider
  /** 共享/观看中：切换信令方式会掐断会话，这里禁用并说明原因 */
  locked: boolean
  pin: string
  link: LinkStatus
  host: HostState
  viewer: ViewerState
  logs: string[]
  onPin: (value: string) => void
  onProvider: (provider: ShareProvider) => void
  onUpdateConfig: (patch: Partial<ShareConfig>) => void
  onRefreshLink: () => void
  onCopyLogs: () => void
  onClose: () => void
}) {
  const [diagOpen, setDiagOpen] = useState(false)
  const [relayDraft, setRelayDraft] = useState(config.relayUrl)
  const [roomDraft, setRoomDraft] = useState(config.relayRoom)

  useEffect(() => {
    setRelayDraft(config.relayUrl)
    setRoomDraft(config.relayRoom)
  }, [config.relayUrl, config.relayRoom])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="sr-drawer-backdrop" onMouseDown={onClose}>
      <aside
        className="sr-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sr-advanced-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="sr-drawer-head">
          <div className="sr-drawer-heading">
            <span className="sr-drawer-mark" aria-hidden="true">
              <RadioTower size={19} strokeWidth={1.9} />
            </span>
            <div>
              <span className="sr-kicker">CONNECTION</span>
              <h3 id="sr-advanced-title">连接与高级设置</h3>
              <p>信令、房间口令与 ICE；改完对下一次开房生效。</p>
            </div>
          </div>
          <button
            type="button"
            className="sr-icon-btn"
            onClick={onClose}
            title="关闭"
            aria-label="关闭连接与高级设置"
          >
            <X size={17} strokeWidth={2} />
          </button>
        </header>

        <div className="sr-drawer-body">
          <section className="sr-settings-section">
            <div className="sr-settings-title">
              <span className="sr-settings-num">01</span>
              <div>
                <h4>
                  <Server size={14} strokeWidth={1.9} />
                  信令方式
                </h4>
                <p>只负责让双方找到彼此并交换 SDP / ICE，不转发画面。</p>
              </div>
            </div>

            <div className="sr-choice-grid" role="radiogroup" aria-label="信令方式">
              <label
                className={`sr-choice${provider === 'relay' ? ' is-selected' : ''}${
                  locked ? ' is-locked' : ''
                }`}
              >
                <input
                  type="radio"
                  name="sr-share-provider"
                  checked={provider === 'relay'}
                  disabled={locked}
                  onChange={() => onProvider('relay')}
                />
                <span className="sr-choice-radio" aria-hidden="true" />
                <span className="sr-choice-copy">
                  <b>
                    公网中继
                    <em>推荐</em>
                  </b>
                  <span>跨网络也能用邀请码入房，不必和房主在同一局域网。</span>
                </span>
              </label>
              <label
                className={`sr-choice${provider === 'local' ? ' is-selected' : ''}${
                  locked ? ' is-locked' : ''
                }`}
              >
                <input
                  type="radio"
                  name="sr-share-provider"
                  checked={provider === 'local'}
                  disabled={locked}
                  onChange={() => onProvider('local')}
                />
                <span className="sr-choice-radio" aria-hidden="true" />
                <span className="sr-choice-copy">
                  <b>本机信令</b>
                  <span>房主自己监听端口，不依赖中继；只有同一局域网可以加入。</span>
                </span>
              </label>
            </div>

            {locked && (
              <p className="sr-note is-warn">
                正在共享或观看中。切换信令方式会掐断当前会话，请先停止再切换。
              </p>
            )}

            {provider === 'relay' && (
              <div className="sr-form-grid">
                <label className="sr-field sr-field-wide">
                  <span>中继地址</span>
                  <input
                    value={relayDraft}
                    placeholder="wss://share.example.com/ws"
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(event) => setRelayDraft(event.target.value)}
                    onBlur={() => onUpdateConfig({ relayUrl: relayDraft.trim() })}
                  />
                </label>
                <label className="sr-field sr-field-wide">
                  <span>中继房间名（留空自动生成）</span>
                  <input
                    value={roomDraft}
                    placeholder="例如 FAMILY-1"
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(event) => setRoomDraft(event.target.value)}
                    onBlur={() => onUpdateConfig({ relayRoom: roomDraft.trim() })}
                  />
                </label>
              </div>
            )}

            <p className="sr-fine-print">
              画面始终走 WebRTC：优先 STUN 打洞直连，必要时才由 TURN 转发。中继没设口令时，
              房间号就是唯一的门禁——别长期用固定房间名。
            </p>
          </section>

          <section className="sr-settings-section">
            <div className="sr-settings-title">
              <span className="sr-settings-num">02</span>
              <div>
                <h4>
                  <LockKeyhole size={14} strokeWidth={1.9} />
                  房间 PIN
                </h4>
                <p>给邀请加一道软门槛，PIN 会随邀请码一起发给受邀的人。</p>
              </div>
            </div>
            <label className="sr-field sr-field-wide">
              <span>PIN（可选，最多 32 位）</span>
              <input
                type="text"
                value={pin}
                maxLength={32}
                autoComplete="off"
                placeholder="留空表示不设口令"
                onChange={(event) => onPin(event.target.value)}
              />
            </label>
            <p className="sr-fine-print">PIN 是防误入的软门槛，不是加密边界；媒体由 DTLS-SRTP 保护。</p>
          </section>

          <section className="sr-settings-section">
            <div className="sr-settings-title">
              <span className="sr-settings-num">03</span>
              <div>
                <h4>
                  <Gauge size={14} strokeWidth={1.9} />
                  ICE：STUN / TURN
                </h4>
                <p>STUN 用来发现公网地址；直连打洞失败时，由内置公共 TURN 兜底。</p>
              </div>
            </div>

            <div className="sr-form-grid">
              <label className="sr-field sr-field-wide">
                <span>STUN（每行一个）</span>
                <textarea
                  rows={2}
                  defaultValue={config.ice.stun.join('\n')}
                  spellCheck={false}
                  onBlur={(event) => {
                    const stun = event.target.value
                      .split('\n')
                      .map((line) => line.trim())
                      .filter(isStunUrl)
                    onUpdateConfig({
                      ice: { ...config.ice, stun: stun.length ? stun : DEFAULT_CONFIG.ice.stun },
                    })
                  }}
                />
              </label>
              <label className="sr-field sr-field-wide">
                <span>TURN 地址（留空 = 只打洞）</span>
                <input
                  key={`turn-${config.ice.turn}`}
                  defaultValue={config.ice.turn}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="turn:turn.example.com:3478"
                  onBlur={(event) =>
                    onUpdateConfig({
                      ice: {
                        ...config.ice,
                        turn: isTurnUrl(event.target.value) ? event.target.value.trim() : '',
                      },
                    })
                  }
                />
              </label>
              <label className="sr-field">
                <span>TURN 用户名</span>
                <input
                  key={`turn-user-${config.ice.turnUser}`}
                  defaultValue={config.ice.turnUser}
                  autoComplete="off"
                  onBlur={(event) =>
                    onUpdateConfig({
                      ice: { ...config.ice, turnUser: event.target.value.trim() },
                    })
                  }
                />
              </label>
              <label className="sr-field">
                <span>TURN 密码</span>
                <input
                  key={`turn-pass-${config.ice.turnPass}`}
                  type="password"
                  defaultValue={config.ice.turnPass}
                  autoComplete="new-password"
                  onBlur={(event) =>
                    onUpdateConfig({
                      ice: { ...config.ice, turnPass: event.target.value.trim() },
                    })
                  }
                />
              </label>
            </div>
            <p className="sr-fine-print">
              默认已内置公共 TURN，只会在直连失败时使用；它是第三方公共节点，可用性不受本应用保证。
              可替换为自建 TURN，清空地址则只打洞。
            </p>
          </section>

          <section className="sr-settings-section">
            <div className="sr-pref-row">
              <div>
                <b>开播时在频道里发一条邀请</b>
                <p>带邀请码的一条消息，方便还没打开共享页的频道成员直接加入。</p>
              </div>
              <SwitchControl
                checked={config.announceInChat}
                label="开播时在频道里发一条邀请"
                onChange={(checked) => onUpdateConfig({ announceInChat: checked })}
              />
            </div>
          </section>

          <section className="sr-settings-section sr-diagnostics-section">
            <button
              type="button"
              className="sr-diag-toggle"
              aria-expanded={diagOpen}
              onClick={() => setDiagOpen((open) => !open)}
            >
              <span className="sr-diag-toggle-label">
                <Activity size={14} strokeWidth={1.9} />
                连接诊断
              </span>
              <span className="sr-diag-toggle-meta">
                {logs.length} 条日志
                <ChevronDown
                  size={14}
                  strokeWidth={2}
                  className={diagOpen ? 'is-open' : ''}
                  aria-hidden="true"
                />
              </span>
            </button>
            {diagOpen && (
              <Suspense fallback={<p className="sr-fine-print">正在加载诊断面板…</p>}>
                <ShareDiagnostics
                  link={link}
                  host={host}
                  viewer={viewer}
                  provider={provider}
                  config={config}
                  logs={logs}
                  onRefresh={onRefreshLink}
                  onCopyLogs={onCopyLogs}
                />
              </Suspense>
            )}
          </section>
        </div>
      </aside>
    </div>
  )
}
