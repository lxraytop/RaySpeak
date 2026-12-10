import { X } from 'lucide-react'
import type { ShareNotice } from '../../share/types'

/**
 * 行内提示条：开始/暂停/结束/取消都会在这里留一句话（Piik 的 notice pill）。
 * 与 toast 的区别是它留在页面里，不抢焦点、不会被下一条消息顶掉。
 */
export function NoticeBar({
  notice,
  onDismiss,
}: {
  notice: ShareNotice | null
  onDismiss: () => void
}) {
  if (!notice) return null
  return (
    <div className={`share-notice is-${notice.tone}`} role="status" aria-live="polite">
      <span>{notice.text}</span>
      <button className="share-notice-close" onClick={onDismiss} title="关闭提示">
        <X size={12} strokeWidth={2.4} />
      </button>
    </div>
  )
}
