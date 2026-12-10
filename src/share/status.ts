// 状态语义：把 phase/stage 投影成一套视觉词汇（tone + 文案）。
//
// 对应 Piik 的 deriveHostStatus / deriveViewerStatus：状态本身属于状态机，
// 这里只做「当前事实 → 一枚灯」的翻译，没有计时器、没有恢复逻辑。

import type {
  HostState,
  LinkStatus,
  ShareProvider,
  TransportPath,
  ViewerState,
} from './types'

export type StatusTone = 'off' | 'busy' | 'live' | 'warn' | 'bad'

export interface ShareStatus {
  tone: StatusTone
  label: string
  pulse?: boolean
}

export function providerLabel(provider: ShareProvider): string {
  return provider === 'relay' ? '自建中继' : '本机信令（自带服务端）'
}

/** 房间灯：只反映「能不能收发信令」，不代表媒体已连通。 */
export function linkStatus(link: LinkStatus, provider: ShareProvider): ShareStatus {
  switch (link.phase) {
    case 'listening':
      return { tone: 'busy', label: '等待好友加入', pulse: true }
    case 'joining':
      return { tone: 'busy', label: '正在连接房主', pulse: true }
    case 'ready':
      return { tone: 'live', label: provider === 'relay' ? '中继房间已就绪' : '房间已就绪' }
    case 'error':
      return { tone: 'bad', label: '信令不可用' }
    default:
      return { tone: 'off', label: '还没有房间' }
  }
}

export function hostStatus(host: HostState): ShareStatus {
  if (host.phase === 'live' && host.paused) return { tone: 'warn', label: '已暂停' }
  switch (host.phase) {
    case 'starting':
      return { tone: 'busy', label: '正在开始', pulse: true }
    case 'live':
      return { tone: 'live', label: '共享中' }
    case 'ending':
      return { tone: 'busy', label: '正在结束', pulse: true }
    case 'error':
      return { tone: 'bad', label: '失败' }
    default:
      return { tone: 'off', label: '未分享' }
  }
}

export function viewerStatus(viewer: ViewerState): ShareStatus {
  switch (viewer.stage) {
    case 'joining':
      return { tone: 'busy', label: viewer.retries ? `重连中（${viewer.retries}/3）` : '正在连接', pulse: true }
    case 'waiting':
      return { tone: 'warn', label: '等待播放' }
    case 'playing':
      return viewer.localPaused
        ? { tone: 'warn', label: '已暂停' }
        : { tone: 'live', label: '观看中' }
    case 'paused':
      return { tone: 'warn', label: viewer.localPaused ? '已暂停' : '共享者已暂停' }
    case 'ended':
      return { tone: 'off', label: '已结束' }
    case 'error':
      return { tone: 'bad', label: '连接失败' }
    default:
      return { tone: 'off', label: '未观看' }
  }
}

export function pathLabel(path: TransportPath): string {
  if (path === 'direct') return '直连'
  if (path === 'relay') return '中继'
  return '未知'
}

export const TONE_CLASS: Record<StatusTone, string> = {
  off: 'is-off',
  busy: 'is-busy',
  live: 'is-live',
  warn: 'is-warn',
  bad: 'is-bad',
}
