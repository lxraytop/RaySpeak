// 屏幕共享邀请码（v3）。
//
// 与 v2 的区别：房间不再依附 TeamSpeak 频道，而是**房主自己的信令服务地址 + 房间号**。
// 这与 piik 的邀请链接同构——邀请码就是「去哪儿连、进哪个房间、口令是什么」。
//
// 码里只有房主地址（局域网 IP 或自建中继域名）、房间号与 PIN，
// 不含服务器地址、密钥或身份凭据。真正的加密由 WebRTC 的 DTLS-SRTP 负责。

export interface ShareInvite {
  version: 3
  /** 信令服务地址：ws://192.168.1.7:7980 或 wss://share.example.com */
  url: string
  /** 房间号 */
  room: string
  pin: string
  /** 房主昵称，只用于界面上显示「谁在共享」 */
  hostName: string
}

const PREFIX = 'RS3.'
/**
 * 信令地址：`ws://host:port` 或带路径的 `ws://host:port/ws`。
 *
 * 路径必须允许——中继服务端普遍挂在 `/ws` 上（`server/share-relay/server.mjs` 只在
 * `/ws` 与 `/` 上接受 Upgrade）。早期这里用 `[^\s/]` 把路径整段拒掉，
 * 结果内置中继地址 `ws://150.109.229.235:8787/ws` 生成的邀请码**自己都解不出来**。
 */
const URL_PATTERN = /^wss?:\/\/[^\s/]{3,200}(\/[^\s]{0,120})?$/i

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(value: string): string {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

export function encodeInvite(invite: ShareInvite): string {
  const payload = {
    v: 3,
    url: invite.url.slice(0, 200),
    room: invite.room.slice(0, 32),
    pin: invite.pin.slice(0, 32),
    host: invite.hostName.slice(0, 24),
  }
  return PREFIX + toBase64Url(JSON.stringify(payload))
}

export function decodeInvite(raw: string): ShareInvite | null {
  const code = raw.trim()
  if (!code.startsWith(PREFIX)) return null
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(fromBase64Url(code.slice(PREFIX.length)))
  } catch {
    return null
  }
  if (!parsed || parsed.v !== 3) return null
  const url = typeof parsed.url === 'string' ? parsed.url : ''
  const room = typeof parsed.room === 'string' ? parsed.room : ''
  if (!URL_PATTERN.test(url) || !room) return null
  return {
    version: 3,
    url,
    room: room.replace(/[^A-Za-z0-9-]/g, '').slice(0, 32),
    pin: typeof parsed.pin === 'string' ? parsed.pin.slice(0, 32) : '',
    hostName: typeof parsed.host === 'string' ? parsed.host.slice(0, 24) : '',
  }
}

const INVITE_IN_TEXT = /RS3\.[A-Za-z0-9_-]{8,4096}/

/** 从一段聊天文本里找出可用的邀请码（没有或无效返回 null）。 */
export function findShareInvite(text: string): ShareInvite | null {
  const found = INVITE_IN_TEXT.exec(text)
  if (!found) return null
  return decodeInvite(found[0])
}

/** 聊天里只显示人能读的部分：把邀请码本身从文本里抹掉。 */
export function stripInviteCode(text: string): string {
  return text.replace(new RegExp(INVITE_IN_TEXT.source, 'g'), '').replace(/\s{2,}/g, ' ').trim()
}
