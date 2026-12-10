// 控制面信令（v2）。
//
// 消息集合对齐 Piik 的房间信令：会话必须可重播（`announce`），暂停/恢复是会话上的
// 显式事件而不是重新协商 SDP，观众通过 `hello` 请求加入、由共享者 `welcome`/`deny`
// 决定是否放行（Piik 的准入与容量上限）。
//
// 传输层不在乎负载长什么样：服务端提供方把它切片塞进 TeamSpeak 私有/频道消息，
// 自建中继提供方把它当作 WebSocket 的 `payload` 字段原样转发。双方都只看到完整 JSON。
//
// 说明：房间 PIN 是「防误入」的软门槛，不是安全边界——它随加入请求以明文发给共享者，
// 不做密钥派生。真正的加密由 WebRTC 的 DTLS-SRTP 负责。

import type { ShareSessionInfo } from './types'

export const SIGNAL_VERSION = 2
/** 单条信令上限，与 Rust 侧 `share::link::MAX_PAYLOAD` 对齐 */
export const MAX_SIGNAL_BYTES = 200_000

export type SignalMessage =
  /** 共享者 → 频道：这里有一条共享（后进房间的人靠重播拿到列表） */
  | { t: 'announce'; v: number; s: ShareSessionInfo }
  /** 共享者 → 频道：共享结束 */
  | { t: 'off'; s: string }
  | { t: 'pause'; s: string }
  | { t: 'resume'; s: string }
  /** 观众 → 共享者：请求加入（pin 为空表示房间没有门槛） */
  | { t: 'hello'; v: number; s: string; name: string; pin: string }
  /** 共享者 → 观众：允许加入 */
  | { t: 'welcome'; s: string; host: string; name: string; audio: boolean }
  /** 共享者 → 观众：拒绝（容量、PIN、状态） */
  | { t: 'deny'; s: string; code: string; message: string }
  /** 共享者 → 观众：SDP offer（共享者才是持轨道的一方，与 piik 同方向） */
  | { t: 'offer'; s: string; sdp: string }
  /** 观众 → 共享者：SDP answer */
  | { t: 'answer'; s: string; sdp: string }
  | { t: 'ice'; s: string; r: 'host' | 'viewer'; c: RTCIceCandidateInit }
  /** 观众 → 共享者：主动离开 */
  | { t: 'bye'; s: string }
  /** 任意成员 → 频道：这里有人想拿到当前共享列表（共享者据此重播） */
  | { t: 'probe'; s: string }

export function encodeSignal(message: SignalMessage): string {
  return JSON.stringify(message)
}

function asSession(value: unknown): ShareSessionInfo | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Partial<ShareSessionInfo>
  if (typeof raw.sid !== 'string' || !raw.sid) return null
  if (typeof raw.hostId !== 'string' || !raw.hostId) return null
  const quality = raw.quality as ShareSessionInfo['quality'] | undefined
  return {
    sid: raw.sid,
    hostId: raw.hostId,
    hostName: typeof raw.hostName === 'string' ? raw.hostName.slice(0, 64) : '',
    name: typeof raw.name === 'string' ? raw.name.slice(0, 120) : '屏幕共享',
    sourceName: typeof raw.sourceName === 'string' ? raw.sourceName.slice(0, 120) : '屏幕',
    sourceKind: raw.sourceKind === 'window' ? 'window' : 'monitor',
    quality: {
      resolution: Number(quality?.resolution) || 1080,
      frameRate: Number(quality?.frameRate) || 30,
      bitrateMbps: Number(quality?.bitrateMbps) || 0,
      systemAudio: Boolean(quality?.systemAudio),
    },
    hasAudio: Boolean(raw.hasAudio),
    paused: Boolean(raw.paused),
    startedAt: Number(raw.startedAt) || Date.now(),
    viewers: Math.max(0, Number(raw.viewers) || 0),
  }
}

/** 解析对端信令。任何字段不合法都返回 null——单条脏数据不该影响整个房间。 */
export function decodeSignal(raw: string): SignalMessage | null {
  if (!raw || raw.length > MAX_SIGNAL_BYTES) return null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object') return null
  const message = value as Record<string, unknown> & { t?: unknown; s?: unknown }
  if (typeof message.t !== 'string') return null
  const sid = typeof message.s === 'string' ? message.s : ''
  switch (message.t) {
    case 'announce': {
      const session = asSession(message.s)
      return session ? { t: 'announce', v: SIGNAL_VERSION, s: session } : null
    }
    case 'probe':
      return { t: 'probe', s: '' }
    case 'off':
    case 'pause':
    case 'resume':
    case 'bye':
      return sid ? ({ t: message.t, s: sid } as SignalMessage) : null
    case 'hello':
      return sid
        ? {
            t: 'hello',
            v: SIGNAL_VERSION,
            s: sid,
            name: typeof message.name === 'string' ? message.name.slice(0, 64) : '',
            pin: typeof message.pin === 'string' ? message.pin.slice(0, 32) : '',
          }
        : null
    case 'welcome':
      return sid
        ? {
            t: 'welcome',
            s: sid,
            host: typeof message.host === 'string' ? message.host : '',
            name: typeof message.name === 'string' ? message.name.slice(0, 64) : '',
            audio: Boolean(message.audio),
          }
        : null
    case 'deny':
      // sid 可能为空：共享者拒绝了「连会话都还没建立的请求」（例如已经停止共享）。
      return {
        t: 'deny',
        s: sid,
        code: typeof message.code === 'string' ? message.code.slice(0, 40) : 'session/denied',
        message:
          typeof message.message === 'string' ? message.message.slice(0, 200) : '共享者拒绝了请求',
      }
    case 'offer':
    case 'answer':
      return sid && typeof message.sdp === 'string' && message.sdp.length < MAX_SIGNAL_BYTES
        ? ({ t: message.t, s: sid, sdp: message.sdp } as SignalMessage)
        : null
    case 'ice': {
      const candidate = message.c as RTCIceCandidateInit | undefined
      if (!sid || !candidate || typeof candidate.candidate !== 'string') return null
      return {
        t: 'ice',
        s: sid,
        r: message.r === 'host' ? 'host' : 'viewer',
        c: candidate,
      }
    }
    default:
      return null
  }
}

/** 从聊天文本里识别共享信令分片（自建中继不需要，服务端通道用于兜底过滤）。 */
export function looksLikeSignalText(text: string): boolean {
  return text.startsWith('RSSIG1|')
}
