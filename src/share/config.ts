// 共享配置：控制面提供方、公网中继、ICE、画质档位。
//
// 与 Piik 的对应关系：
// - `provider=relay` ↔ 自建 Piik Server（这里用 `server/share-relay` 或任意实现）；
// - `provider=local` ↔ Piik App 自带房间服务（房主一开就监听端口，观众用邀请码连）；
// - `ice` ↔ Piik 的 STUN 配置；默认同时内置一个公共 TURN 兜底；
// - `maxViewers` ↔ Piik 房间的观众上限（默认 20）。
//
// **默认是 `relay`**：屏幕共享的主要场景是异地，本机信令的邀请码里是内网地址，
// 外地朋友根本路由不到。中继只转发 SDP/ICE 几 KB 的字符串，看不到也解不开画面，
// 媒体面仍是 WebRTC 点对点：优先 STUN 打洞，严格 NAT 下用内置 TURN 转发。
//
// 配置独立存 localStorage（`rayspeak.share.v5`）：共享层是单例，设置页与共享页
// 都订阅同一份配置，避免「设置页改了但共享页还在用旧值」。

import { normalizeQuality } from './quality'
import type { ShareProvider, ShareQuality } from './types'

export type Degradation = 'balanced' | 'resolution' | 'framerate'

export interface IceConfig {
  /** 多个 STUN 地址，按顺序尝试 */
  stun: string[]
  /** TURN 地址；默认是内置公共节点，清空表示只打洞、不启用 TURN */
  turn: string
  turnUser: string
  turnPass: string
}

export interface ShareConfig {
  provider: ShareProvider
  /** 房主模式下信令服务监听的端口 */
  signalPort: number
  /** 自建中继地址，支持 ws:// wss:// https:// (自动换成 wss) */
  relayUrl: string
  /** 中继可选的口令；与中继服务端的 SHARE_RELAY_TOKEN 一致 */
  relayToken: string
  /** 中继房间名；留空则用「频道派生的房间哈希」，再兜底 public 大厅 */
  relayRoom: string
  maxViewers: number
  /** 开始共享时在当前频道发一条带邀请码的聊天消息 */
  announceInChat: boolean
  quality: ShareQuality
  degradation: Degradation
  ice: IceConfig
}

const KEY = 'rayspeak.share.v5'
/** v4 默认 TURN 为空；迁到 v5 时自动补上内置公共节点，之后用户清空仍保持不启用。 */
const LEGACY_V4_KEY = 'rayspeak.share.v4'
/** v3 默认还是「本机信令」，迁移时要把提供方换成公网中继并补上默认 TURN。 */
const LEGACY_V3_KEY = 'rayspeak.share.v3'

const STUN_PRESETS = ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302']

/**
 * 内置的公网中继地址。
 *
 * 屏幕共享默认必须能跨网络：控制面只转发 SDP/ICE 几 KB 的字符串，看不到也解不开
 * 画面（媒体面始终是 WebRTC 点对点 + STUN 打洞）。所以默认走这台中继，
 * 「本机信令」降级成显式选项——它只适合双方在同一局域网的情况。
 */
export const DEFAULT_RELAY_URL = 'ws://150.109.229.235:8787/ws'

/**
 * 内置的公共 TURN 兜底（UDP 3478）。
 *
 * 仅在直连打洞失败时使用，流量仍由 DTLS-SRTP 端到端加密。它是第三方公共节点，
 * 可用性不受本项目保证；用户可在设置里替换为自建 TURN，或清空地址退化为只打洞。
 * 地址与凭据来自该公共节点的公开配置。
 */
export const DEFAULT_TURN_URL = 'turn:146.190.244.213:3478?transport=udp'
export const DEFAULT_TURN_USER = 'quickblox'
export const DEFAULT_TURN_PASS = 'baccb97ba2d92d71e26eb9886da5f1e0'

export const DEFAULT_CONFIG: ShareConfig = {
  provider: 'relay',
  signalPort: 7980,
  relayUrl: DEFAULT_RELAY_URL,
  relayToken: '',
  relayRoom: '',
  maxViewers: 20,
  announceInChat: true,
  quality: { resolution: 1080, frameRate: 30, bitrateMbps: 0, systemAudio: false },
  // 默认「保分辨率」：共享的是桌面文字，掉分辨率比掉帧更伤——一糊就完全读不了。
  // 这条同时决定 `contentHint='text'`，Chromium 会优先保住细节。
  degradation: 'resolution',
  ice: {
    stun: [...STUN_PRESETS],
    turn: DEFAULT_TURN_URL,
    turnUser: DEFAULT_TURN_USER,
    turnPass: DEFAULT_TURN_PASS,
  },
}

const STUN_PATTERN = /^stuns?:[^\s/]{3,120}$/i
const TURN_PATTERN = /^turns?:[^\s/]{3,160}$/i

export function isStunUrl(value: string): boolean {
  return STUN_PATTERN.test(value.trim())
}

export function isTurnUrl(value: string): boolean {
  return TURN_PATTERN.test(value.trim())
}

/** 中继地址 → WebSocket 地址。用户填 https:// 时换成 wss://。 */
export function relaySocketUrl(raw: string): string {
  const value = raw.trim()
  if (!value) return ''
  if (/^wss?:\/\//i.test(value)) return value
  if (/^https:\/\//i.test(value)) return value.replace(/^https:/i, 'wss:')
  if (/^http:\/\//i.test(value)) return value.replace(/^http:/i, 'ws:')
  return `wss://${value.replace(/^\/+/, '')}`
}

export function isRelayUrl(value: string): boolean {
  const socket = relaySocketUrl(value)
  if (!socket) return false
  try {
    const url = new URL(socket)
    return url.protocol === 'ws:' || url.protocol === 'wss:'
  } catch {
    return false
  }
}

function normalizeConfig(raw: unknown): ShareConfig {
  const value = (raw ?? {}) as Partial<ShareConfig> & { ice?: Partial<IceConfig> }
  const stun = Array.isArray(value.ice?.stun)
    ? value.ice.stun.filter((item): item is string => typeof item === 'string' && isStunUrl(item))
    : []
  const turn = typeof value.ice?.turn === 'string' && isTurnUrl(value.ice.turn) ? value.ice.turn : ''
  const provider = value.provider === 'local' ? 'local' : 'relay'
  const relayUrl = typeof value.relayUrl === 'string' ? value.relayUrl.trim().slice(0, 200) : ''
  return {
    provider,
    signalPort: Math.min(65535, Math.max(1024, Number(value.signalPort) || 7980)),
    // 选了中继却把地址清空 = 死路一条（开房会直接报「还没有配置自建中继地址」）。
    // 回落内置地址，让「想用中继」永远能开得出房间。
    relayUrl: provider === 'relay' ? relayUrl || DEFAULT_RELAY_URL : relayUrl,
    relayToken: typeof value.relayToken === 'string' ? value.relayToken.slice(0, 128) : '',
    relayRoom: typeof value.relayRoom === 'string' ? value.relayRoom.trim().slice(0, 64) : '',
    maxViewers: Math.min(20, Math.max(1, Number(value.maxViewers) || 20)),
    announceInChat: value.announceInChat !== false,
    quality: normalizeQuality(value.quality),
    degradation:
      value.degradation === 'balanced' || value.degradation === 'framerate'
        ? value.degradation
        : 'resolution',
    ice: {
      stun: stun.length ? stun : [...STUN_PRESETS],
      turn,
      turnUser: typeof value.ice?.turnUser === 'string' ? value.ice.turnUser.slice(0, 64) : '',
      turnPass: typeof value.ice?.turnPass === 'string' ? value.ice.turnPass.slice(0, 64) : '',
    },
  }
}

/**
 * v4 / v3 旧配置迁移。
 *
 * 旧版本默认没有 TURN。这里只对旧存储键补默认 TURN；新键 v5 中用户主动清空 turn
 * 不会被再次填回，所以「清空 = 只打洞」仍是有效的手动开关。
 */
function migrateLegacy(
  parsed: Partial<ShareConfig> & { ice?: Partial<IceConfig> },
  fromV3: boolean,
): ShareConfig {
  const hasCustomTurn =
    typeof parsed.ice?.turn === 'string' && isTurnUrl(parsed.ice.turn)
  const ice: Partial<IceConfig> = hasCustomTurn
    ? { ...parsed.ice }
    : {
        ...parsed.ice,
        turn: DEFAULT_TURN_URL,
        turnUser: DEFAULT_TURN_USER,
        turnPass: DEFAULT_TURN_PASS,
      }
  const base = fromV3
    ? {
        ...parsed,
        provider: 'relay' as const,
        relayUrl: parsed.relayUrl?.trim() || DEFAULT_RELAY_URL,
      }
    : parsed
  return normalizeConfig({ ...base, ice })
}

function read(): ShareConfig {
  // 首次运行没有存储值时，必须用 DEFAULT_CONFIG 归一化：直接 normalize(null)
  // 会把 provider 之类的默认值丢掉（曾经因此「默认提供方」永远回落到旧值）。
  try {
    const raw = localStorage.getItem(KEY)
    if (raw) return normalizeConfig(JSON.parse(raw))
    const v4 = localStorage.getItem(LEGACY_V4_KEY)
    if (v4) {
      const migrated = migrateLegacy(JSON.parse(v4), false)
      localStorage.setItem(KEY, JSON.stringify(migrated))
      localStorage.removeItem(LEGACY_V4_KEY)
      return migrated
    }
    // v3 的默认是「本机信令」：老用户升上来以后邀请码里仍然是内网地址，
    // 异地一律连不上。这里把 v3 一律迁到中继（用户之后仍可手动切回本机）。
    const v3 = localStorage.getItem(LEGACY_V3_KEY)
    if (v3) {
      const migrated = migrateLegacy(JSON.parse(v3), true)
      localStorage.setItem(KEY, JSON.stringify(migrated))
      localStorage.removeItem(LEGACY_V3_KEY)
      return migrated
    }
    return normalizeConfig(DEFAULT_CONFIG)
  } catch {
    return normalizeConfig(DEFAULT_CONFIG)
  }
}

let current: ShareConfig = read()
const listeners = new Set<() => void>()

export const shareConfig = {
  get: (): ShareConfig => current,
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
  update(patch: Partial<ShareConfig>) {
    const next = normalizeConfig({ ...current, ...patch })
    current = next
    try {
      localStorage.setItem(KEY, JSON.stringify(next))
    } catch {
      /* 存储不可用时只影响下次启动 */
    }
    for (const listener of listeners) listener()
  },
  /** 设置页改画质时单独走这条，避免把整个配置对象重建 */
  setQuality(quality: ShareQuality) {
    shareConfig.update({ quality: normalizeQuality(quality) })
  },
}

/** 交给 RTCPeerConnection 的 ICE 配置。TURN 为空时只返回 STUN。 */
export function iceServers(config: ShareConfig = current): RTCIceServer[] {
  const servers: RTCIceServer[] = []
  for (const url of config.ice.stun) {
    if (isStunUrl(url)) servers.push({ urls: url })
  }
  if (isTurnUrl(config.ice.turn)) {
    servers.push({
      urls: config.ice.turn,
      username: config.ice.turnUser || undefined,
      credential: config.ice.turnPass || undefined,
    })
  }
  return servers
}

export function hasTurn(config: ShareConfig = current): boolean {
  return isTurnUrl(config.ice.turn)
}

/**
 * 信令地址是否只在局域网/本机可达。
 *
 * 房主自带信令服务（`provider=local`）时，邀请码里的地址是 `ws://<内网IP>:<端口>`，
 * 外地朋友根本路由不到——这是「跨网络连不上」最常见的原因，界面上要提前说清楚，
 * 而不是等对方粘了邀请码才发现进不去房间。
 */
export function isPrivateSignalUrl(raw: string): boolean {
  const value = raw.trim()
  if (!value) return false
  let host: string
  try {
    host = new URL(value).hostname.toLowerCase()
  } catch {
    return false
  }
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.lan')) return true
  // IPv6 回环 / 链路本地
  if (host.startsWith('[')) {
    const inner = host.slice(1, -1)
    return inner === '::1' || inner.startsWith('fe80:') || inner.startsWith('fc') || inner.startsWith('fd')
  }
  const parts = host.split('.')
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return false
  const [a, b] = parts.map(Number)
  if (a === 127 || a === 10 || a === 0) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 169 && b === 254) return true
  // 运营商级 NAT（100.64.0.0/10）：看着像公网，其实外面也进不来
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}
