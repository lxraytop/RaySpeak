// 安装器写入的默认配置（Rust 侧 get_install_config → %APPDATA%\gg.rayspeak.app\install.json）。
//
// 只在「配置指纹变了」时套用一次：首次安装、或用户用安装器重新配置过。
// 套用后用户仍然可以在设置页随时改，改完不会被下一次启动覆盖。

import { isTauri, protocol, type InstallConfigDto } from './protocol'
import { captureAudioProfile, loadSettings, saveSettings, type Settings } from './settings'
import { shareConfig } from './share/config'

const APPLIED_KEY = 'rayspeak.install.applied'

function clamp(value: unknown, min: number, max: number): number | null {
  const number = Number(value)
  if (!Number.isFinite(number)) return null
  return Math.max(min, Math.min(max, Math.round(number)))
}

/** 套用安装器配置，返回写进设置的补丁；没有可套用的内容时返回 null。 */
export async function applyInstallConfig(): Promise<Partial<Settings> | null> {
  if (!isTauri) return null
  let config: InstallConfigDto | null = null
  try {
    config = await protocol.getInstallConfig()
  } catch {
    return null
  }
  if (!config) return null

  const fingerprint = JSON.stringify(config)
  try {
    if (localStorage.getItem(APPLIED_KEY) === fingerprint) return null
  } catch {
    /* 存储不可用时照常套用一次 */
  }

  const patch: Partial<Settings> = {}
  const nickname = config.nickname?.trim()
  if (nickname) patch.nickname = nickname.slice(0, 30)

  const audio = config.audio ?? {}
  if (audio.denoise === 'off' || audio.denoise === 'rnnoise' || audio.denoise === 'dfn') {
    patch.denoise = audio.denoise
  }
  if (audio.inputMode === 'vad' || audio.inputMode === 'ptt' || audio.inputMode === 'open') {
    patch.inputMode = audio.inputMode
  }
  const inputVolume = clamp(audio.inputVolume, 0, 150)
  if (inputVolume !== null) patch.inputVolume = inputVolume
  const outputVolume = clamp(audio.outputVolume, 0, 150)
  if (outputVolume !== null) patch.outputVolume = outputVolume

  if (Object.keys(patch).length > 0) {
    const next: Settings = { ...loadSettings(), ...patch }
    // 扁平字段改了，当前激活的那套音频配置要跟着同步，否则切配置时会回退。
    if (next.audioProfiles.length > 0) {
      next.audioProfiles = next.audioProfiles.map((profile) =>
        profile.id === next.activeProfileId
          ? captureAudioProfile(next, profile.id, profile.name)
          : profile,
      )
    }
    saveSettings(next)
  }

  const share = config.share
  if (share) {
    const sharePatch: Parameters<typeof shareConfig.update>[0] = {}
    const port = clamp(share.signalPort, 1024, 65535)
    if (port !== null) sharePatch.signalPort = port
    if (share.quality) {
      sharePatch.quality = { ...shareConfig.get().quality, ...share.quality }
    }
    if (Object.keys(sharePatch).length > 0) shareConfig.update(sharePatch)
  }

  try {
    localStorage.setItem(APPLIED_KEY, fingerprint)
  } catch {
    /* 存不了就下次再套一次，幂等 */
  }
  return Object.keys(patch).length > 0 ? patch : null
}
