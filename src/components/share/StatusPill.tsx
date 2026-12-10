import { TONE_CLASS, type ShareStatus } from '../../share/status'

/** 一枚状态灯：tone + 文案 + 可选脉冲，供网络/共享/观看共用。 */
export function StatusPill({
  status,
  className = '',
}: {
  status: ShareStatus
  className?: string
}) {
  return (
    <span
      className={`share-status ${TONE_CLASS[status.tone]}${status.pulse ? ' is-pulse' : ''} ${className}`.trim()}
    >
      <i aria-hidden="true" />
      {status.label}
    </span>
  )
}
