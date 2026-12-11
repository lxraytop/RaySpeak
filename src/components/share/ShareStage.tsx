import { Eye, MonitorUp, Pause, Play, Square, TriangleAlert } from 'lucide-react'
import { useEffect, useRef, type ReactNode } from 'react'
import type { HostState, ViewerState } from '../../share/types'

function Overlay({
  tone,
  title,
  hint,
  action,
}: {
  tone: 'busy' | 'warn' | 'off' | 'bad'
  title: string
  hint?: string
  action?: ReactNode
}) {
  return (
    <div className={`share-overlay is-${tone}`}>
      <div className="share-overlay-card">
        <b>{title}</b>
        {hint && <span>{hint}</span>}
        {action}
      </div>
    </div>
  )
}

/**
 * 共享舞台：共享者看本地预览，观看者看远端画面。
 *
 * 覆盖层与 Piik 的 StageOverlay 对齐：starting / paused / ended / error 都有
 * 明确说明，自动播放被拦截时给「点击播放」，而不是让画面无声黑屏。
 *
 * 这里不做任何「能不能开始」的判断：按钮是否可用、禁用时该说什么，都由页面给
 * `canStart` / `disabledHint`，舞台只负责把状态如实画出来。
 */
export function ShareStage({
  host,
  viewer,
  mode,
  canStart,
  disabledHint,
  onStart,
  onPlayBlocked,
  onPlay,
  onTogglePause,
  onExitView,
}: {
  host: HostState
  viewer: ViewerState
  /** 当前页签：决定空闲时舞台给的是「开始共享」还是「去看别人的共享」 */
  mode: 'host' | 'viewer'
  canStart: boolean
  /** 不能开始时给用户的一句话（没有就只禁用按钮） */
  disabledHint?: string
  onStart: () => void
  onPlayBlocked: () => void
  onPlay: () => void
  onTogglePause: () => void
  onExitView: () => void
}) {
  const localRef = useRef<HTMLVideoElement>(null)
  const remoteRef = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    if (localRef.current) localRef.current.srcObject = host.stream ?? null
  }, [host.stream])

  useEffect(() => {
    const element = remoteRef.current
    if (!element) return
    element.srcObject = viewer.stream ?? null
    if (!viewer.stream) return
    void element.play().catch(() => onPlayBlocked())
  }, [viewer.stream, onPlayBlocked])

  // 只要不是 idle，就说明有一起观看会话（含连接中/暂停/结束/失败）。
  const viewing = viewer.stage !== 'idle'
  const broadcasting = host.phase === 'live' || host.phase === 'starting'

  return (
    <div className={`share-stage${viewing ? ' viewing' : broadcasting ? ' broadcasting' : ''}`}>
      {viewing && (
        <video
          ref={remoteRef}
          autoPlay
          playsInline
          className="share-video"
          onClick={() => {
            if (viewer.needsPlay) onPlay()
          }}
        />
      )}
      {!viewing && broadcasting && (
        <video ref={localRef} autoPlay muted playsInline className="share-video" />
      )}

      {!viewing && host.phase === 'starting' && (
        <Overlay tone="busy" title="正在开始共享…" hint="正在建立采集与编码管线。" />
      )}
      {!viewing && host.phase === 'live' && host.paused && (
        <Overlay
          tone="warn"
          title="已暂停共享"
          hint="朋友会看到暂停提示，画面保持最后一帧；点工具栏的「继续」恢复。"
        />
      )}
      {!viewing && host.phase === 'ended' && (
        <Overlay
          tone="off"
          title="共享已结束"
          hint="房间还开着，随时可以重新开始。"
          action={
            <button className="primary-btn" disabled={!canStart} onClick={onStart}>
              <MonitorUp size={14} /> 重新开始共享
            </button>
          }
        />
      )}
      {!viewing && host.phase === 'error' && (
        <Overlay
          tone="bad"
          title="共享没有开始"
          hint={host.failure?.message ?? '请查看排障提示后重试。'}
          action={
            <button className="primary-btn" disabled={!canStart} onClick={onStart}>
              <MonitorUp size={14} /> 重试
            </button>
          }
        />
      )}

      {viewing && viewer.stage === 'joining' && (
        <Overlay tone="busy" title="正在连接共享者…" hint="通常几秒内出画面；超过 30 秒会提示超时。" />
      )}
      {viewing && viewer.stage === 'waiting' && (
        <Overlay
          tone="warn"
          title="点击播放"
          hint="浏览器或 WebView2 阻止了自动播放，点一下即可开始。"
          action={
            <button className="primary-btn" onClick={onPlay}>
              <Play size={14} /> 播放画面
            </button>
          }
        />
      )}
      {viewing && viewer.stage === 'paused' && (
        <Overlay
          tone="warn"
          title={viewer.localPaused ? '你暂停了画面' : '共享者暂停了画面'}
          hint={viewer.localPaused ? '只影响你自己，共享者仍在分享。' : '共享者恢复后会立即继续。'}
          action={
            viewer.localPaused ? (
              <button className="primary-btn" onClick={onTogglePause}>
                <Play size={14} /> 继续观看
              </button>
            ) : undefined
          }
        />
      )}
      {viewing && viewer.stage === 'ended' && (
        <Overlay
          tone="off"
          title="共享已结束"
          hint="对方停止了分享，或已经离开房间。"
          action={
            <button className="ghost-btn" onClick={onExitView}>
              返回共享列表
            </button>
          }
        />
      )}
      {viewing && viewer.stage === 'error' && (
        <Overlay
          tone="bad"
          title="无法接收画面"
          hint={viewer.failure?.message ?? '请确认邀请码里的地址能连通（同一局域网，或已指向自建中继）。'}
          action={
            <button className="ghost-btn" onClick={onExitView}>
              返回共享列表
            </button>
          }
        />
      )}

      {!viewing && !broadcasting && host.phase !== 'ended' && host.phase !== 'error' && (
        <div className="share-empty">
          <span className="share-empty-orb" />
          {mode === 'viewer' ? (
            <>
              <Eye size={30} strokeWidth={1.6} />
              <strong>观看别人的共享</strong>
              <span>在左侧粘贴邀请码加入房间，然后从列表里点「观看」。</span>
            </>
          ) : (
            <>
              <MonitorUp size={30} strokeWidth={1.6} />
              <strong>共享你的屏幕</strong>
              <span>点一下就开始：自动开房间、采集并生成邀请码，语音不受影响。</span>
              <button className="primary-btn" disabled={!canStart} onClick={onStart}>
                <MonitorUp size={14} /> 开始共享
              </button>
              {!canStart && disabledHint && (
                <span className="share-empty-hint">{disabledHint}</span>
              )}
            </>
          )}
        </div>
      )}

      {host.phase === 'live' && host.stats?.ended && (
        <div className="share-stage-warning is-bad">
          <TriangleAlert size={13} />
          采集已中断：显示器被拔掉、锁屏或远程桌面会话切换了。重新开始共享即可恢复。
        </div>
      )}

      {(viewing ? viewer.stage === 'playing' || viewer.stage === 'paused' : broadcasting) && (
        <div className="share-stage-badges">
          <span className={`share-live-pill${viewing && viewer.stage === 'paused' ? ' is-paused' : ''}`}>
            <span className="share-dot" />
            {viewing
              ? `${viewer.hostName || '成员'} 的画面`
              : host.paused
                ? '已暂停'
                : '正在共享'}
          </span>
          <div className="share-stage-actions">
            {viewing ? (
              <button
                className="ghost-btn"
                title={viewer.localPaused ? '继续播放' : '暂停（仅本机）'}
                onClick={onTogglePause}
              >
                {viewer.localPaused ? <Play size={12} /> : <Pause size={12} />}
                {viewer.localPaused ? '继续' : '暂停'}
              </button>
            ) : (
              <span className="share-viewers">
                {host.viewers.length} 人观看
                {host.phase === 'live' && host.paused ? (
                  <>
                    <Square size={10} /> 暂停中
                  </>
                ) : null}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
