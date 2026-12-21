import { useState } from 'react'
import { Check, SlidersHorizontal, Volume2 } from 'lucide-react'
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
import { SwitchControl } from './StudioBits'

/**
 * 画面质量与声音。
 *
 * 三个预设覆盖最常见的场景，细调默认收起；两者都直接对应发送端热更新
 * （`setParameters`），所以共享中切换也不需要重新采集。
 */
export function QualityPicker({
  quality,
  disabled = false,
  audioLocked = false,
  onChange,
}: {
  quality: ShareQuality
  disabled?: boolean
  /** 连接已经建立时，声音开关要重新开始共享才能生效。 */
  audioLocked?: boolean
  onChange: (quality: ShareQuality) => void
}) {
  const [tunedOpen, setTunedOpen] = useState(false)
  const preset = matchPreset(quality)
  const autoMbps = Math.round(screenBitrate(quality) / 1_000_000)

  return (
    <div className="sr-quality-panel">
      <div className="sr-quality-heading">
        <div>
          <span className="sr-field-label">画面质量</span>
          <p>按内容留足码率，共享中修改也即时生效。</p>
        </div>
        <div className="sr-quality-tools">
          {preset === null && <span className="sr-custom-tag">自定义</span>}
          <button
            type="button"
            className={`sr-text-btn${tunedOpen ? ' is-open' : ''}`}
            aria-expanded={tunedOpen}
            onClick={() => setTunedOpen((open) => !open)}
          >
            <SlidersHorizontal size={12} strokeWidth={2} />
            细调
          </button>
        </div>
      </div>

      <div className="sr-presets" role="group" aria-label="画质预设">
        {QUALITY_PRESETS.map((item) => {
          const active = preset === item.id
          return (
            <button
              key={item.id}
              type="button"
              className={`sr-preset${active ? ' is-active' : ''}`}
              aria-pressed={active}
              disabled={disabled}
              title={item.hint}
              onClick={() =>
                onChange({ ...quality, ...item.quality, systemAudio: quality.systemAudio })
              }
            >
              <span className="sr-preset-top">
                <span className="sr-preset-name">{item.name}</span>
                <span className="sr-preset-check" aria-hidden="true">
                  {active && <Check size={10} strokeWidth={3} />}
                </span>
              </span>
              <b>
                {item.quality.resolution === NATIVE_RESOLUTION
                  ? '不缩放'
                  : `${item.quality.resolution}p`}
              </b>
              <small>{item.quality.frameRate} fps</small>
            </button>
          )
        })}
      </div>

      {tunedOpen && (
        <div className="sr-tune">
          <div className="sr-tune-grid">
            <label className="sr-field">
              <span>分辨率</span>
              <select
                value={quality.resolution}
                disabled={disabled}
                onChange={(event) =>
                  onChange({ ...quality, resolution: Number(event.target.value) })
                }
              >
                {SHARE_RESOLUTIONS.map((value) => (
                  <option key={value} value={value}>
                    {value === NATIVE_RESOLUTION ? '原画 · 不缩放' : `${value}p`}
                  </option>
                ))}
              </select>
            </label>
            <label className="sr-field">
              <span>最高帧率</span>
              <select
                value={quality.frameRate}
                disabled={disabled}
                onChange={(event) =>
                  onChange({ ...quality, frameRate: Number(event.target.value) })
                }
              >
                {SHARE_FRAME_RATES.map((value) => (
                  <option key={value} value={value}>
                    {value} fps
                  </option>
                ))}
              </select>
            </label>
            <label className="sr-field sr-field-wide">
              <span>码率上限</span>
              <select
                value={quality.bitrateMbps}
                disabled={disabled}
                onChange={(event) =>
                  onChange({ ...quality, bitrateMbps: Number(event.target.value) })
                }
              >
                {SHARE_BITRATES.map((value) => (
                  <option key={value} value={value}>
                    {value ? `${value} Mbps` : `自动 · 约 ${autoMbps} Mbps`}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="sr-fine-print">只影响发送端；调整时不会重新弹选源窗口，也不会断开观众。</p>
        </div>
      )}

      <div className={`sr-audio-row${audioLocked ? ' is-locked' : ''}`}>
        <span className="sr-audio-icon" aria-hidden="true">
          <Volume2 size={16} strokeWidth={1.9} />
        </span>
        <div className="sr-audio-copy">
          <b>共享系统声音</b>
          <span>
            {audioLocked
              ? '声音在建立连接时确定，下次共享时可调整。'
              : '抓取桌面正在播放的声音，自动排除 RaySpeak 自身。'}
          </span>
        </div>
        <SwitchControl
          checked={quality.systemAudio}
          disabled={disabled || audioLocked}
          label="共享系统声音"
          onChange={(checked) => onChange({ ...quality, systemAudio: checked })}
        />
      </div>
    </div>
  )
}
