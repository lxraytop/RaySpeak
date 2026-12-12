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
 * 来源：**由系统选择器决定**（WebView2 的 `getDisplayMedia`，Chromium 内核底层走 WGC）。
 * 点「开始共享」当场挑整屏或某个窗口，所以这里没有来源下拉——多一个下拉只会和
 * 选择器打架。共享中要换画面点「换画面」，新轨道 `replaceTrack` 进现有连接，观众不断。
 *
 * 画面：三档预设 + 细调（分辨率/帧率/码率）。三项都是发送端热更新
 * （`setParameters`），不需要重新采集，也就不会弹第二次选择器。
 *
 * 声音：WASAPI 进程回环，排除 RaySpeak 自身，抓的是整个桌面的声音。
 */
export function ShareSettings({
  quality,
  disabled,
  onChange,
}: {
  quality: ShareQuality
  disabled: boolean
  onChange: (quality: ShareQuality) => void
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
          <p className="share-settings-hint">
            采集按画面原生尺寸与刷新率进行，降分辨率/降帧率在发送端完成——共享中改任何一项都
            即时生效，观众不用重新连接。想换共享的画面（整屏 ↔ 某个窗口），点「换画面」重新
            选一次即可，连接不会断。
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
