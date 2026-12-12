// 失败分类：把「任意异常」收敛成稳定的 code + 排障清单。
//
// 分层与 Piik 的失败模型一致，四段各管一段链路：
// - `capture/*` / `audio/*`：本机采集（权限、来源消失、设备被占用）
// - `server/*`：TeamSpeak 服务端信令（未连接、不在频道、发送失败、分片过大）
// - `relay/*`：自建中继（未配置、连不上、被拒）
// - `session/*` / `transport/*`：会话准入（人满、PIN 不符）与媒体连通（打洞失败、超时）
//
// Rust 侧只回传 `scope/reason|消息`，这里只认代码；任何文案都能随时改而不影响分支。
// 用户主动取消不是故障（`cancelled`），界面回到 idle 并给一条提示。

import type { ShareAction, ShareFailure } from './types'

const ACTION_FALLBACK: Record<ShareAction, { code: string; message: string }> = {
  capture: { code: 'capture/failed', message: '无法开始采集画面' },
  source: { code: 'source/failed', message: '无法打开这个画面来源' },
  sourceAudio: { code: 'audio/failed', message: '系统声音采集失败' },
  quality: { code: 'quality/failed', message: '画质调整没有生效' },
  link: { code: 'server/not-connected', message: '控制面尚未就绪' },
  session: { code: 'session/failed', message: '共享会话异常' },
  transport: { code: 'transport/failed', message: '无法建立画面连接' },
}

const CODE_MESSAGE: Record<string, string> = {
  'capture/permission': '系统没有允许屏幕采集',
  'capture/no-source': '这个画面来源已经不存在',
  'capture/not-readable': '无法读取这个画面（可能已最小化或受保护）',
  'capture/unavailable': '当前环境不支持屏幕采集',
  'capture/inactive': '采集已经结束',
  'capture/busy': '采集会话过多，请先停止当前共享',
  'capture/constraints': '这个画质档位不被来源支持',
  'capture/cancelled': '已取消开始共享',
  'capture/failed': '无法开始采集画面',
  'source/cancelled': '已取消切换来源，继续使用原来的画面',
  'source/failed': '无法打开这个画面来源',
  'audio/failed': '系统声音不可用，画面继续共享',
  'audio/unavailable': '这台机器不支持进程回环，画面继续共享',
  'audio/not-running': '系统声音采集尚未启动',
  'audio/busy': '系统声音已经在采集',

  'server/not-connected': '还没有连接服务器或不在频道里',
  'server/no-channel': '当前不在任何频道，无法广播共享信令',
  'server/bad-target': '对端标识无效',
  'server/too-large': '信令过大，服务器发送失败',
  'server/delivery-failed': '信令发送失败',
  'server/disconnected': '与信令服务的连接已断开',
  'server/connect-failed': '连不上信令服务',
  // 中继原样透传的拒绝原因（`server/<中继给的 reason>`）。
  'server/unknown': '房间里还没有共享者',
  'server/host-exists': '这个房间里已经有另一位共享者',
  'server/full': '房间人数已满',
  'server/pin': '中继口令不正确',
  'server/room-denied': '信令服务拒绝了这次连接',
  'server/bad-url': '信令地址无效（需要 ws:// 或 wss://）',
  'server/bad-room': '房间号无效',
  'server/listen-failed': '本机信令端口被占用，无法监听',

  'relay/offline': '自建中继尚未连接',
  'relay/auth': '中继拒绝了当前口令',
  'relay/protocol': '中继协议不匹配',

  'session/full': '共享者已达到观看人数上限',
  'session/denied': '共享者拒绝了这次观看',
  'session/pin': '房间 PIN 不正确',
  'session/gone': '这条共享已经结束',
  'session/host-offline': '共享者已离开',
  'session/no-answer': '共享者没有响应',
  'session/failed': '共享会话异常',

  'transport/ice': '无法建立画面连接（打洞失败）',
  'transport/timeout': '等待画面超时',
  'transport/closed': '画面连接已断开',
  'transport/failed': '无法建立画面连接',
}

const CHECKS: Record<string, string[]> = {
  capture: [
    '系统选择器里选「整个屏幕」最稳；选单个窗口时，窗口被最小化或受 DRM 保护会让画面停住。',
    '采集要经过 Chrome 的屏幕捕获权限：被安全软件拦下时先临时关闭再试一次。',
    '共享中的画面突然停住，先点「换画面」重新选一次来源。',
  ],
  source: [
    '点「换画面」重新过一次系统选择器，选一个不同的屏幕或窗口。',
    '窗口刚关闭或刚启动时，选择器里的列表可能是旧的，重开一次即可。',
  ],
  audio: [
    '系统声音依赖 Windows 10 2004+ 与支持进程回环的音频驱动。',
    '独占模式的声卡可能无法回环；关闭独占或改用麦克风共享。',
    '声音失败不会中断画面，可以先继续共享。',
  ],
  server: [
    '确认这台设备能访问公网中继（在「高级设置」里看地址是否填对）。',
    '中继只转发信令，不转发画面；画面仍然需要 UDP 直连或 TURN 兜底。',
    '提示「房间里还没有共享者」时，让对方先点「开始共享」再加入。',
  ],
  relay: [
    '确认中继地址以 ws:// 或 wss:// 开头，并带上服务端监听的端口与路径（例如 /ws）。',
    '中继在 HTTPS 后面时要用 wss://（http 用 ws://），否则浏览器会以混合内容为由拒绝连接。',
    '如果服务端设置了 SHARE_RELAY_TOKEN，客户端的房间 PIN 必须与它一致。',
    '连不上时先在浏览器里打开中继的 /health，应返回一段 JSON。',
  ],
  session: [
    '让对方确认还在共享，并且没有切换频道或关闭共享。',
    '人满时可以让共享者在设置里提高观看上限，或等其他人退出。',
    '房间 PIN 必须双方一致；PIN 为空表示不校验。',
  ],
  transport: [
    '双方都在 NAT 后面时依赖 STUN；公司网络或校园网常拦截 UDP，建议在设置里配置 TURN。',
    '公网中继只转发信令，不转发画面；画面仍然需要 UDP 通路或 TURN。',
    '换一台网络（例如手机热点）可以快速判断是不是网络策略的问题。',
  ],
}

const CHECK_ORDER: Array<[string, string]> = [
  ['permission', 'capture'],
  ['not-readable', 'capture'],
  ['unavailable', 'capture'],
  ['inactive', 'capture'],
  ['no-source', 'source'],
  ['constraints', 'capture'],
  ['audio', 'audio'],
  ['server', 'server'],
  ['relay', 'relay'],
  ['session', 'session'],
  ['transport', 'transport'],
  ['source', 'source'],
  ['capture', 'capture'],
]

function checksFor(code: string): string[] {
  const [scope, reason = ''] = code.split('/')
  if (reason === 'cancelled') return []
  const needle = `${scope} ${reason}`
  for (const [pattern, group] of CHECK_ORDER) {
    if (needle.includes(pattern)) return CHECKS[group] ?? []
  }
  return []
}

function messageFor(code: string, detail: string): string {
  const exact = CODE_MESSAGE[code]
  if (exact) return detail && detail !== code ? `${exact}：${detail}` : exact
  return detail || code
}

/** Rust 命令用 `scope/reason|可读消息` 回传；没有代码时返回 null。 */
export function readFailureCode(raw: string): { code: string; detail: string } | null {
  const split = raw.indexOf('|')
  if (split < 0) return null
  const code = raw.slice(0, split).trim()
  if (!/^[a-z]+\/[a-z-]+$/.test(code)) return null
  return { code, detail: raw.slice(split + 1).trim() }
}

function domExceptionCode(name: string): { code: string; cancelled: boolean } | null {
  switch (name) {
    case 'NotAllowedError':
      return { code: 'capture/permission', cancelled: true }
    case 'AbortError':
      return { code: 'source/cancelled', cancelled: true }
    case 'NotFoundError':
      return { code: 'capture/no-source', cancelled: false }
    case 'NotReadableError':
      return { code: 'capture/not-readable', cancelled: false }
    case 'SecurityError':
      return { code: 'capture/unavailable', cancelled: false }
    case 'InvalidStateError':
      return { code: 'capture/inactive', cancelled: false }
    case 'OverconstrainedError':
      return { code: 'capture/constraints', cancelled: false }
    default:
      return null
  }
}

export function isCancelledError(error: unknown): boolean {
  if (error instanceof DOMException) {
    return error.name === 'AbortError' || error.name === 'NotAllowedError'
  }
  if (error && typeof error === 'object' && 'cancelled' in error) {
    return Boolean((error as { cancelled?: boolean }).cancelled)
  }
  if (error instanceof Error && error.message === 'cancelled') return true
  return false
}

/** 把任意异常收敛成结构化失败。`action` 只用于兜底文案。 */
export function classifyShareFailure(
  error: unknown,
  action: ShareAction = 'capture',
): ShareFailure {
  const raw = error instanceof Error ? error.message : String(error)

  const coded = readFailureCode(raw)
  if (coded) {
    const cancelled = coded.code.endsWith('/cancelled')
    return {
      code: coded.code,
      message: coded.detail || messageFor(coded.code, ''),
      checks: checksFor(coded.code),
      tone: cancelled ? 'warn' : 'bad',
      cancelled,
    }
  }

  if (error instanceof DOMException) {
    const mapped = domExceptionCode(error.name)
    if (mapped) {
      return {
        code: mapped.code,
        message: messageFor(mapped.code, ''),
        checks: checksFor(mapped.code),
        tone: mapped.cancelled ? 'warn' : 'bad',
        cancelled: mapped.cancelled,
      }
    }
    return {
      code: `browser/${error.name || 'unknown'}`,
      message: messageFor(`browser/${error.name || 'unknown'}`, action),
      checks: [],
      tone: 'bad',
      cancelled: false,
    }
  }

  if (isCancelledError(error)) {
    return {
      code: 'capture/cancelled',
      message: '已取消',
      checks: [],
      tone: 'warn',
      cancelled: true,
    }
  }

  const fallback = ACTION_FALLBACK[action]
  return {
    code: fallback.code,
    message: raw && raw !== 'undefined' ? raw : fallback.message,
    checks: checksFor(fallback.code),
    tone: 'bad',
    cancelled: false,
  }
}

/** 只有真正失败才值得弹「共享失败」帮助；取消与网络类提示不算。 */
export function needsFailureHelp(failure: ShareFailure | null): boolean {
  return Boolean(failure && !failure.cancelled && failure.checks.length > 0)
}

/** 会话层的拒绝理由（共享者回 `deny` 时用同一套代码）。 */
export function denialFailure(code: string, message?: string): ShareFailure {
  const normalized = CODE_MESSAGE[code] ? code : 'session/denied'
  return {
    code: normalized,
    message: message || messageFor(normalized, ''),
    checks: checksFor(normalized),
    tone: 'bad',
    cancelled: false,
  }
}
