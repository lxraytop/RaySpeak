import { RefreshCw } from 'lucide-react'
import { useState } from 'react'
import {
  matchPreset,
  NATIVE_RESOLUTION,
  QUALITY_PRESETS,
  SHARE_BITRATES,
  SHARE_FRAME_RATES,
  SHARE_RESOLUTIONS,
  screenBitrate,
} from '../../share/quality'
import type { ShareCaptureSource, ShareQuality, SourceKind } from '../../share/types'

type Tab = 'picture' | 'sound'

/**
 * 分享设置（Piik 的 SharingSettings）。
 *
 * 来源：整个屏幕（DXGI 桌面复制）或某个窗口（WGC 单窗口采集）。两者共用同一条
 * bridge + NVENC 链路，只是帧来源不同，所以共享中切换是热切换，观众不用重连。
 *
 * 画面：三档预设 + 细调（分辨率/帧率/码率）。共享中改任何一项都是热更新：
 * 码率走 NVENC 运行时重配，分辨率靠 NVENC 内部缩放，帧率只是采集线程的节流间隔。
 *
 * 声音：WASAPI 进程回环，**抓什么由来源决定**——窗口只抓该窗口所属进程树，
 * 全屏抓除 RaySpeak 自身外的全部桌面声音。
 *
 * 原来的「带宽不足时」下拉已删除：媒体栈换成 NVENC 恒定码率后它什么都不做，
 * 留着一个点了没反应的选择器只会让人以为设置生效了。
 */
export function ShareSettings({
  quality,
  sources,
  windows,
  kind,
  output,
  windowId,
  windowsLoading,
  disabled,
  onChange,
  onChangeKind,
  onChangeOutput,
  onChangeWindow,
  onRefreshWindows,
}: {
  quality: ShareQuality
  /** 可采集的显示器（DXGI 输出） */
  sources: ShareCaptureSource[]
  /** 可采集的窗口（WGC）；只在切到「窗口」时才枚举 */
  windows: ShareCaptureSource[]
  /** 当前采集来源形态 */
  kind: SourceKind
  /** 当前选中的显示器 id（`output:<序号>`） */
  output?: string
  /** 当前选中的窗口 id（`window:<HWND>`） */
  windowId?: string
  windowsLoading?: boolean
  disabled: boolean
  onChange: (quality: ShareQuality) => void
  onChangeKind: (kind: SourceKind) => void
  onChangeOutput: (index: number) => void
  onChangeWindow: (hwnd: string) => void
  onRefreshWindows: () => void
}) {
  const [tab, setTab] = useState<Tab>('picture')
  const preset = matchPreset(quality)
  const bitrate = screenBitrate(quality) / 1_000_000

  return (
    <div className="share-settings">
      <div className="share-settings-tabs" role="tablist" aria-label="分享设置">
        <button role="tab" aria-selected={tab === 'picture'} className={tab === 'picture' ? 'active' : ''} onClick={() => setTab('picture')}>
          画面
        </button>
        <button role="tab" aria-selected={tab === 'sound'} className={tab === 'sound' ? 'active' : ''} onClick={() => setTab('sound')}>
          声音
        </button>
      </div>

      {/* 来源切换放在两个页签之上：它决定采集什么、声音怎么抓，是最先要选的东西 */}
      <div className="share-source-seg" role="group" aria-label="采集来源">
        <button
          type="button"
          className={kind === 'monitor' ? 'active' : ''}
          disabled={disabled}
          onClick={() => onChangeKind('monitor')}
        >
          整个屏幕
        </button>
        <button
          type="button"
          className={kind === 'window' ? 'active' : ''}
          disabled={disabled}
          onClick={() => onChangeKind('window')}
        >
          指定窗口
        </button>
      </div>

      {tab === 'picture' ? (
        <div className="share-settings-body">
          <div className="share-presets" role="group" aria-label="画质预设">
            {QUALITY_PRESETS.map((item) => (
              <button
                key={item.id}
                className={preset === item.id ? 'active' : ''}
                disabled={disabled}
                title={item.hint}
                onClick={() => onChange({ ...quality, ...item.quality, systemAudio: quality.systemAudio })}
              >
                <b>{item.name}</b>
                <span>
                  {item.quality.resolution === NATIVE_RESOLUTION
                    ? '原画'
                    : item.quality.resolution + 'p'}
                  {item.quality.frameRate}
                </span>
              </button>
            ))}
          </div>

          {kind === 'monitor' ? (
            sources.length > 1 && (
              <label className="share-field">
                <span>显示器</span>
                <select
                  value={output ?? sources[0]?.id ?? ''}
                  disabled={disabled}
                  onChange={(event) =>
                    onChangeOutput(Number(event.target.value.replace('output:', '')))
                  }
                >
                  {sources.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}（{item.width}×{item.height}）
                    </option>
                  ))}
                </select>
              </label>
            )
          ) : (
            // 刷新按钮不能放在 <label> 里：点它会被 label 转给 select
            <div className="share-field share-field-wide">
              <span>
                窗口
                <button
                  type="button"
                  className="share-inline-btn"
                  disabled={windowsLoading}
                  onClick={onRefreshWindows}
                  title="重新枚举窗口"
                >
                  <RefreshCw size={11} className={windowsLoading ? 'spin' : undefined} /> 刷新
                </button>
              </span>
              <select
                aria-label="窗口"
                value={windowId ?? windows[0]?.id ?? ''}
                disabled={disabled || windows.length === 0}
                onChange={(event) => onChangeWindow(event.target.value.replace('window:', ''))}
              >
                {windows.length === 0 && (
                  <option value="">{windowsLoading ? '正在枚举窗口…' : '没有可共享的窗口'}</option>
                )}
                {windows.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}（{item.width}×{item.height}）
                  </option>
                ))}
              </select>
            </div>
          )}

          <label className="share-field">
            <span>分辨率</span>
            <select
              value={quality.resolution}
              disabled={disabled}
              onChange={(event) => onChange({ ...quality, resolution: Number(event.target.value) })}
            >
              {SHARE_RESOLUTIONS.map((value) => (
                <option key={value} value={value}>
                  {value === NATIVE_RESOLUTION ? '原画（不缩放）' : value + 'p'}
                </option>
              ))}
            </select>
          </label>
          <label className="share-field">
            <span>帧率</span>
            <select
              value={quality.frameRate}
              disabled={disabled}
              onChange={(event) => onChange({ ...quality, frameRate: Number(event.target.value) })}
            >
              {SHARE_FRAME_RATES.map((value) => (
                <option key={value} value={value}>
                  {value}fps
                </option>
              ))}
            </select>
          </label>
          <label className="share-field">
            <span>码率</span>
            <select
              value={quality.bitrateMbps}
              disabled={disabled}
              onChange={(event) => onChange({ ...quality, bitrateMbps: Number(event.target.value) })}
            >
              {SHARE_BITRATES.map((value) => (
                <option key={value} value={value}>
                  {value ? `${value} Mbps` : `自动 ${bitrate.toFixed(0)}`}
                </option>
              ))}
            </select>
          </label>
          <p className="share-settings-hint">
            {kind === 'window'
              ? '窗口采集走 WGC：窗口关掉共享会自动停止，窗口改尺寸会自动重建编码链路，观众不用重连。窗口被完全遮挡时画面会停住，露出来立刻恢复。'
              : '采集始终按显示器原生尺寸抓帧，降分辨率由 NVENC 在编码段完成，降帧率由采集线程节流——所以共享中改任何一项都即时生效，观众不用重新连接。'}
          </p>
        </div>
      ) : (
        <div className="share-settings-body">
          <label className={`share-switch${quality.systemAudio ? ' on' : ''}`}>
            <input
              type="checkbox"
              checked={quality.systemAudio}
              disabled={disabled}
              onChange={(event) => onChange({ ...quality, systemAudio: event.target.checked })}
            />
            <span className="share-switch-track" />
            <span>
              <b>{kind === 'window' ? '共享该窗口的声音' : '共享系统声音'}</b>
              <i>
                {kind === 'window'
                  ? 'WASAPI 进程回环，只抓这个窗口所属进程（及其子进程）的声音，其他程序一律不发。需要 Windows 10 2004+。'
                  : 'WASAPI 进程回环，已排除 RaySpeak 自身；需要 Windows 10 2004+。'}
              </i>
            </span>
          </label>
          <p className="share-settings-hint">
            声音失败不会中断画面。音频轨在建立连接时就定了，共享中切换这个开关需要重新
            开始共享才生效；切换采集来源（屏幕 ↔ 窗口）时声音目标会跟着换，观众不用重连。
          </p>
        </div>
      )}
    </div>
  )
}
