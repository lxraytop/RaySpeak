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
import type { ShareQuality } from '../../share/types'

type Tab = 'picture' | 'sound'

/**
 * 分享设置（Piik 的 SharingSettings）。
 *
 * 画面：三档预设 + 细调（分辨率/帧率/码率/优先策略）。共享中改帧率与码率是热更新，
 * 改分辨率会重开一次采集——界面直接说明这一点，避免用户以为设置没生效。
 * 声音：系统声音开关（进程回环，排除 RaySpeak 自身）。
 */
export function ShareSettings({
  quality,
  degradation,
  disabled,
  onChange,
  onChangeDegradation,
}: {
  quality: ShareQuality
  degradation: 'balanced' | 'resolution' | 'framerate'
  disabled: boolean
  onChange: (quality: ShareQuality) => void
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
            采集始终按屏幕原生尺寸与刷新率抓帧，降分辨率与降帧率都在发送端完成，
            所以共享中改任何一项都即时生效，不会重新弹选择器。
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
            声音失败不会中断画面。开始共享后再打开此开关会重启一次声音采集。
          </p>
        </div>
      )}
    </div>
  )
}
