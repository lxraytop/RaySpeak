import { Copy, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import { Modal } from '../Modal'
import type { ShareFailure } from '../../share/types'

/**
 * 共享失败帮助：稳定代码 + 可执行检查清单 + 复制。
 *
 * 与 Piik 的 ShareFailureHelp 对齐：不展示异常原文（可能含本机路径与地址），
 * 只给用户能自己动手做的事；「复制」也只带代码与一句话。
 */
export function FailureDialog({
  failure,
  onClose,
  onCopy,
}: {
  failure: ShareFailure
  onClose: () => void
  onCopy: (text: string) => void
}) {
  const [copied, setCopied] = useState(false)
  return (
    <Modal title="共享没有按预期工作" subtitle={failure.message} onClose={onClose}>
      <div className="share-failure">
        <code>{failure.code}</code>
        <ol>
          {failure.checks.map((check) => (
            <li key={check}>{check}</li>
          ))}
        </ol>
        <div className="share-failure-foot">
          <span className="share-failure-hint">
            <TriangleAlert size={12} /> 仍无法解决时，可以把下面的代码发给管理员。
          </span>
          <button
            className="ghost-btn"
            onClick={() => {
              onCopy(`RaySpeak 屏幕共享\n${failure.message}\n${failure.code}`)
              setCopied(true)
            }}
          >
            <Copy size={13} /> {copied ? '已复制' : '复制代码'}
          </button>
        </div>
      </div>
    </Modal>
  )
}
