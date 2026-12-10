import { useCallback, useEffect, useRef, useState } from 'react'
import { Monitor, Radio, RefreshCw, Share2, Square, Volume2 } from 'lucide-react'
import { useAppShare } from '../hooks/useAppShare'

interface Props {
  connected: boolean
  demoMode: boolean
  /** 0..150 */
  volume: number
  onVolume: (value: number) => void
  onOpenSettings: () => void
  onToast: (message: string) => void
}

/**
 * 语音条上的「共享电脑音频」快捷入口。
 *
 * 点一下弹目标列表（整个系统 / 正在出声的应用），共享中就变成停止 + 音量，
 * 详细状态仍在设置页（`AppShareCard`）。两个组件共用 `useAppShare`，状态一致。
 */
export function AppShareQuick({
  connected,
  demoMode,
  volume,
  onVolume,
  onOpenSettings,
  onToast,
}: Props) {
  const share = useAppShare({ connected, demoMode, volume, onToast })
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const running = share.running
  const disabled = demoMode || !connected

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  const pick = useCallback(
    async (pid: number | null, name: string) => {
      if (await share.start(pid, name)) setOpen(false)
    },
    [share.start],
  )

  return (
    <div className="vb-share-wrap" ref={wrapRef}>
      <button
        className={`vb-share-entry ${running ? 'active' : ''}`}
        onClick={() => setOpen((value) => !value)}
        disabled={disabled}
        title={disabled ? '连接语音后才能共享电脑音频' : '共享电脑音频'}
      >
        {running ? (
          <Radio size={14} strokeWidth={2.2} />
        ) : (
          <Share2 size={14} strokeWidth={2.1} />
        )}
        <span className="vb-share-text">
          {running ? `共享中 · ${share.status?.name || '应用音频'}` : '共享电脑音频'}
        </span>
      </button>

      {open && (
        <div className="vb-share-pop" role="dialog" aria-label="共享电脑音频">
          <div className="vb-share-pop-head">
            <strong>共享电脑音频</strong>
            <span>{running ? '正在随语音发送' : '选择要共享的声音来源'}</span>
          </div>

          {running ? (
            <>
              <div className="vb-share-status">
                <Radio size={12} strokeWidth={2.2} />
                <span className="vb-share-status-name">{share.status?.name || '应用音频'}</span>
                <em>{(share.status?.levelDb ?? -90).toFixed(0)} dBFS</em>
              </div>
              <div className="vb-share-vol">
                <Volume2 size={12} strokeWidth={2} />
                <input
                  type="range"
                  min={0}
                  max={150}
                  step={1}
                  value={volume}
                  onChange={(event) => onVolume(Number(event.target.value))}
                />
                <span>{volume}%</span>
              </div>
              {share.status?.hint && <p className="vb-share-hint">{share.status.hint}</p>}
              <button
                className="vb-share-item danger"
                onClick={() => void share.stop()}
                disabled={share.busy}
              >
                <Square size={12} strokeWidth={2.2} />
                停止共享
              </button>
            </>
          ) : (
            <>
              <button className="vb-share-item" onClick={() => void pick(null, '整个系统')}>
                <Monitor size={13} strokeWidth={1.9} />
                整个系统
                <em>不含 RaySpeak</em>
              </button>
              {share.targets.map((target) => (
                <button
                  key={target.pid}
                  className="vb-share-item"
                  onClick={() => void pick(target.pid, target.name)}
                >
                  <Radio size={13} strokeWidth={1.9} />
                  {target.name}
                  {!target.playing && <em>未在播放</em>}
                </button>
              ))}
              {share.targets.length === 0 && (
                <p className="vb-share-empty">
                  没有检测到正在出声的应用，先播放音乐再点刷新
                </p>
              )}
              <button
                className="vb-share-refresh"
                onClick={() => void share.refresh()}
                disabled={share.loading}
              >
                <RefreshCw size={12} strokeWidth={2} />
                {share.loading ? '扫描中…' : '刷新列表'}
              </button>
            </>
          )}

          <button
            className="vb-share-more"
            onClick={() => {
              setOpen(false)
              onOpenSettings()
            }}
          >
            更多设置（音量 / 状态 / 诊断）
          </button>
        </div>
      )}
    </div>
  )
}
