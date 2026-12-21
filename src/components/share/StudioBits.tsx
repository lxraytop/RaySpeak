import type { ShareStatus } from '../../share/status'
import { TONE_CLASS } from '../../share/status'

/**
 * 共享页的通用小部件。
 *
 * 状态灯只翻译 `share/status.ts` 的事实，不在这里重新推导会话状态；
 * 开关走原生 button + role="switch"，保证键盘和读屏都能操作。
 */
export function StatusBadge({
  status,
  className = '',
}: {
  status: ShareStatus
  className?: string
}) {
  return (
    <span className={`sr-status ${TONE_CLASS[status.tone]}${className ? ` ${className}` : ''}`}>
      <i aria-hidden="true" />
      {status.label}
    </span>
  )
}

export function SwitchControl({
  checked,
  disabled = false,
  label,
  onChange,
}: {
  checked: boolean
  disabled?: boolean
  label: string
  onChange: (checked: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`sr-switch${checked ? ' is-on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span aria-hidden="true" />
    </button>
  )
}

/** 给没有真实头像的观众生成稳定的色相（只影响展示，不承载身份）。 */
export function hueFromString(value: string): number {
  let hash = 0
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0
  }
  return hash % 360
}
