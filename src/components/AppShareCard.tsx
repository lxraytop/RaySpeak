import { useEffect, useMemo, useRef, useState } from 'react'
import { Play, RotateCcw, Square, Volume2 } from 'lucide-react'
import type { Settings } from '../settings'
import type { AppShareTargetDto } from '../protocol'
import { useAppShare } from '../hooks/useAppShare'
import { Select, SetCard, SettingRow, Slider } from './ui'

interface Props {
  settings: Settings
  connected: boolean
  demoMode: boolean
  onChange: (patch: Partial<Settings>) => void
  onToast: (message: string) => void
}

const SYSTEM_KEY = 'system'

/**
 * 应用音频共享面板（设置页）。
 *
 * 与麦克风共用同一条上行：Rust 侧把目标应用的回环音频混进 20 ms 帧再编码，
 * 所以这里只需要选目标、开关和音量，不涉及第二个连接或第二条语音流。
 */
export function AppShareCard({ settings, connected, demoMode, onChange, onToast }: Props) {
  const share = useAppShare({
    connected,
    demoMode,
    volume: settings.appShareVolume,
    onToast,
  })
  const [targetKey, setTargetKey] = useState<string>(SYSTEM_KEY)
  const restored = useRef(false)
  const running = share.running
  const blocked = demoMode || !connected

  // 列表刷新后如果原来选中的应用不在了，退回「整个系统」，避免选到空目标。
  useEffect(() => {
    setTargetKey((key) =>
      key === SYSTEM_KEY || share.targets.some((target) => String(target.pid) === key)
        ? key
        : SYSTEM_KEY,
    )
  }, [share.targets])

  // 记住上次共享的应用（按进程名，pid 每次启动都会变）。
  useEffect(() => {
    if (restored.current || share.targets.length === 0) return
    restored.current = true
    const saved = settings.appShareTargetExe
    if (!saved) return
    const match = share.targets.find(
      (target: AppShareTargetDto) => target.exe.toLowerCase() === saved.toLowerCase(),
    )
    if (match) setTargetKey(String(match.pid))
  }, [settings.appShareTargetExe, share.targets])

  const options = useMemo(
    () => [
      { value: SYSTEM_KEY, label: '整个系统（不含 RaySpeak 声音）' },
      ...share.targets.map((target) => ({
        value: String(target.pid),
        label: target.playing ? target.name : `${target.name}（未在播放）`,
      })),
    ],
    [share.targets],
  )

  const selected = share.targets.find((target) => String(target.pid) === targetKey)

  const start = async () => {
    if (running || share.busy) return
    if (selected) {
      if (await share.start(selected.pid, selected.name)) {
        onChange({ appShareTargetExe: selected.exe })
      }
      return
    }
    if (await share.start(null, '整个系统')) onChange({ appShareTargetExe: '' })
  }

  const message = share.error ?? share.status?.error ?? null

  return (
    <SetCard title="应用音频共享" desc="把其他应用正在播放的声音混进语音上行">
      <SettingRow
        title="共享目标"
        desc={
          connected ? '正在出声的应用排在前面；也可共享整个系统' : '连接语音后即可开始共享'
        }
      >
        <div className="profile-row">
          <Select
            value={targetKey}
            options={options}
            onChange={(value) => setTargetKey(value)}
            disabled={running || blocked}
          />
          <button
            className="small-btn"
            onClick={() => void share.refresh()}
            disabled={share.loading || running || demoMode}
          >
            <RotateCcw size={13} strokeWidth={2} />
            {share.loading ? '扫描中…' : '刷新列表'}
          </button>
        </div>
      </SettingRow>

      <SettingRow title="共享音量" desc="只影响发送出去的应用音频，不改本机播放音量">
        <Slider
          value={settings.appShareVolume}
          min={0}
          max={150}
          suffix="%"
          onChange={(value) => onChange({ appShareVolume: value })}
        />
      </SettingRow>

      <div className="inline-actions">
        <button
          className="small-btn"
          onClick={() => void start()}
          disabled={share.busy || blocked || running}
        >
          <Play size={13} strokeWidth={2.2} />
          {share.busy && !running ? '正在启动…' : '开始共享'}
        </button>
        <button
          className="small-btn"
          onClick={() => void share.stop()}
          disabled={share.busy || !running}
        >
          <Square size={13} strokeWidth={2.2} />
          停止共享
        </button>
        <span className="set-note">
          {blocked
            ? demoMode
              ? '演示模式不采集真实音频'
              : '未连接语音，无法共享'
            : running
              ? '沿用当前语音编码；想要立体声/更高码率，请在「输入方式」里开音乐模式'
              : '与麦克风同时发送，麦克风静音不影响这里'}
        </span>
      </div>

      <div className="perm-row">
        <span>共享状态</span>
        <span className={`status-chip ${running ? 'online' : 'unsupported'}`}>
          {running ? `共享中 · ${share.status?.name || '应用音频'}` : '未启动'}
        </span>
      </div>
      <div className="perm-row">
        <span>
          <Volume2 size={12} strokeWidth={2} /> 捕获电平 / 已发送帧
        </span>
        <strong>
          {running
            ? `${(share.status?.levelDb ?? -90).toFixed(0)} dBFS · ${share.status?.frames ?? 0}`
            : '—'}
        </strong>
      </div>
      <div className="perm-row">
        <span>断流样本 / 静音时长</span>
        <strong>
          {running
            ? `${((share.status?.underruns ?? 0) / 48).toFixed(1)} ms · ${((share.status?.idleMs ?? 0) / 1000).toFixed(1)}s`
            : '—'}
        </strong>
      </div>
      <div className="perm-row">
        <span>处理耗时 / 缓冲深度</span>
        <strong>
          {running
            ? `${(share.status?.tickMs ?? 0).toFixed(1)} ms · ${(share.status?.bufferedMs ?? 0).toFixed(0)} ms`
            : '—'}
        </strong>
      </div>
      {running && (share.status?.tickMs ?? 0) > 16 && (
        <p className="set-note warn">
          每帧处理已接近 20 ms 上限（{(share.status?.tickMs ?? 0).toFixed(1)} ms），
          卡顿来自 CPU 而不是时钟：把降噪换成 RNNoise / 关闭，或降低共享音量再试。
        </p>
      )}

      {message && <p className="set-note warn">{message}</p>}
      {running && share.status?.hint && <p className="set-note warn">{share.status.hint}</p>}

      <p className="set-note">
        采集的是系统混音输出回环：需要 Windows 10 2004 及以上。外放时请戴耳机，
        否则队友声音会被麦克风二次采集形成回声；受 DRM 保护的内容（部分音乐/视频）
        无法采集，只会表现为没有声音。
      </p>
    </SetCard>
  )
}
