import { Activity, Gauge, Lock, Server, X } from 'lucide-react'
import { Suspense, lazy, useEffect, useState } from 'react'
import { DEFAULT_CONFIG, DEFAULT_RELAY_URL, isStunUrl, isTurnUrl, type ShareConfig } from '../../share/config'
import type { HostState, LinkStatus, ShareProvider, ViewerState } from '../../share/types'

// 诊断面板只在展开时才加载，平时不占主包体积。
const ShareDiagnostics = lazy(() => import('./ShareDiagnostics'))

/**
 * 高级设置抽屉：信令方式、中继、PIN、STUN/TURN、频道通告、连接诊断。
 *
 * 这些都是「配一次就不动」的东西，放在主流程里会让人不知道该先点哪个；
 * 但也不能藏到找不到——共享页右上角常驻一个入口。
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
    <div className="share-drawer-overlay" onMouseDown={onClose}>
      <aside className="share-drawer" onMouseDown={(event) => event.stopPropagation()}>
        <header className="share-drawer-head">
          <div>
            <h3>高级设置</h3>
            <p>信令、中继、PIN 与 ICE；改完对下一次开房间生效。</p>
          </div>
          <button className="icon-btn" onClick={onClose} title="关闭">
            <X size={16} strokeWidth={2} />
          </button>
        </header>

        <div className="share-drawer-body">
          <section className="share-card">
            <div className="share-card-title">
              <Server size={14} strokeWidth={2} />
              信令方式
            </div>
            <div className="share-provider" role="radiogroup" aria-label="信令方式">
              <label className={provider === 'relay' ? 'selected' : ''}>
                <input
                  type="radio"
                  name="share-provider"
                  checked={provider === 'relay'}
                  disabled={locked}
                  onChange={() => onProvider('relay')}
                />
                <b>公网中继（默认）</b>
                <span>外地朋友直接用邀请码就能进房间，不需要你们在同一局域网</span>
              </label>
              <label className={provider === 'local' ? 'selected' : ''}>
                <input
                  type="radio"
                  name="share-provider"
                  checked={provider === 'local'}
                  disabled={locked}
                  onChange={() => onProvider('local')}
                />
                <b>本机信令（仅同一局域网）</b>
                <span>房主自己监听端口，不依赖任何服务器；邀请码里是内网地址，外地连不上</span>
              </label>
            </div>
            {locked && (
              <p className="share-hint share-hint-warn">
                正在共享或观看中，切换信令方式会掐断当前会话。先停止再切换。
              </p>
            )}

            {provider === 'relay' && (
              <div className="share-relay-form">
                <label>
                  <span>中继地址</span>
                  <input
                    value={relayDraft}
                    placeholder={DEFAULT_RELAY_URL}
                    onChange={(event) => setRelayDraft(event.target.value)}
                    onBlur={() => onUpdateConfig({ relayUrl: relayDraft.trim() })}
                  />
                </label>
                <label>
                  <span>房间名（留空自动生成）</span>
                  <input
                    value={roomDraft}
                    placeholder="例如 FAMILY-1"
                    onChange={(event) => setRoomDraft(event.target.value)}
                    onBlur={() => onUpdateConfig({ relayRoom: roomDraft.trim() })}
                  />
                </label>
              </div>
            )}
            <p className="share-hint">
              信令只负责「谁在共享、能不能加入、SDP 怎么换」；画面始终是 WebRTC 点对点，
              不经过这台服务端。中继没设口令时，房间号就是唯一的门禁——别用固定房间名。
            </p>
          </section>

          <section className="share-card">
            <div className="share-card-title">
              <Lock size={14} strokeWidth={2} />
              房间 PIN
            </div>
            <input
              value={pin}
              maxLength={32}
              placeholder="可选：开始共享时生效"
              onChange={(event) => onPin(event.target.value)}
            />
            <p className="share-hint">
              留空表示不设口令。设了之后，观看的人必须用带同一个 PIN 的邀请码才能进来。
            </p>
          </section>

          <section className="share-card">
            <div className="share-card-title">
              <Gauge size={14} strokeWidth={2} />
              ICE（STUN / TURN）
            </div>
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
                    onUpdateConfig({
                      ice: { ...config.ice, stun: stun.length ? stun : DEFAULT_CONFIG.ice.stun },
                    })
                  }}
                />
              </label>
              <label>
                <span>TURN（打洞失败时兜底）</span>
                <input
                  defaultValue={config.ice.turn}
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
              <label>
                <span>TURN 用户名</span>
                <input
                  defaultValue={config.ice.turnUser}
                  onBlur={(event) =>
                    onUpdateConfig({ ice: { ...config.ice, turnUser: event.target.value.trim() } })
                  }
                />
              </label>
              <label>
                <span>TURN 密码</span>
                <input
                  type="password"
                  defaultValue={config.ice.turnPass}
                  onBlur={(event) =>
                    onUpdateConfig({ ice: { ...config.ice, turnPass: event.target.value.trim() } })
                  }
                />
              </label>
            </div>
            <p className="share-hint">
              STUN 只负责发现公网地址；TURN 会在直连失败时转发画面。跨网络时没有 TURN，
              一旦打洞失败画面会一直停在「连接中」。
            </p>
          </section>

          <section className="share-card">
            <label className="share-switch">
              <input
                type="checkbox"
                checked={config.announceInChat}
                onChange={(event) => onUpdateConfig({ announceInChat: event.target.checked })}
              />
              <span className="share-switch-track" />
              <span>
                <b>开始共享时在频道里发一条消息</b>
                <i>带邀请码，方便还没打开共享页的成员一键加入。</i>
              </span>
            </label>
          </section>

          <section className="share-card">
            <button
              className="share-diag-toggle"
              aria-expanded={diagOpen}
              onClick={() => setDiagOpen((open) => !open)}
            >
              <Activity size={13} /> 连接诊断
              <span>{logs.length} 条日志</span>
            </button>
            {diagOpen && (
              <Suspense fallback={<p className="share-hint">正在加载诊断面板…</p>}>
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
