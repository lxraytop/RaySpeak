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
import type { ShareCaptureSource, ShareQuality } from '../../share/types'

type Tab = 'picture' | 'sound'

/**
 * 分享设置（Piik 的 SharingSettings）。
 *
 * 画面：三档预设 + 细调（显示器/分辨率/帧率/码率/优先策略）。共享中改任何一项都是
 * 热更新：码率走 NVENC 运行时重配，分辨率靠 NVENC 内部缩放，帧率只是采集线程的节流
 * 间隔；换显示器会重建采集与编码器，观众按带内 SPS 自动跟上，不需要重连。
 * 声音：系统声音开关（进程回环，排除 RaySpeak 自身）。
 */
export function ShareSettings({
  quality,
  degradation,
  sources,
  output,
  disabled,
  onChange,
  onChangeOutput,
  onChangeDegradation,
}: {
  quality: ShareQuality
  degradation: 'balanced' | 'resolution' | 'framerate'
  /** 可采集的显示器（DXGI 输出） */
  sources: ShareCaptureSource[]
  /** 当前选中的显示器 id（`output:<序号>`） */
  output?: string
  disabled: boolean
  onChange: (quality: ShareQuality) => void
  onChangeOutput: (index: number) => void
  onChangeDegradation: (mode: 'balanced' | 'resolution' | 'framerate') => void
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

          {sources.length > 1 && (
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
          <label className="share-field">
            <span>带宽不足时</span>
            <select
              value={degradation}
              disabled={disabled}
              onChange={(event) =>
                onChangeDegradation(
                  event.target.value === 'resolution'
                    ? 'resolution'
                    : event.target.value === 'framerate'
                      ? 'framerate'
                      : 'balanced',
                )
              }
            >
              <option value="balanced">均衡</option>
              <option value="resolution">保清晰（可能掉帧）</option>
              <option value="framerate">保流畅（可能变糊）</option>
            </select>
          </label>
          <p className="share-settings-hint">
            采集始终按显示器原生尺寸抓帧，降分辨率由 NVENC 在编码段完成，降帧率由采集线程
            节流——所以共享中改任何一项都即时生效，观众不用重新连接。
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
              <b>共享系统声音</b>
              <i>WASAPI 进程回环，已排除 RaySpeak 自身；需要 Windows 10 2004+。</i>
            </span>
          </label>
          <p className="share-settings-hint">
            声音失败不会中断画面。音频轨在建立连接时就定了，共享中切换这个开关需要重新
            开始共享才生效。
          </p>
        </div>
      )}
    </div>
  )
}
