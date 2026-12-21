import { Copy, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import { Modal } from '../Modal'
import type { ShareFailure } from '../../share/types'

/**
 * 共享失败帮助：稳定代码 + 可执行检查清单 + 复制。
 *
 * 不展示异常原文（可能含本机路径与地址），只给用户能自己动手做的事；
 * 「复制」也只带代码与一句话。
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
      <div className="sr-failure">
        <div className="sr-failure-head">
          <span className="sr-failure-icon" aria-hidden="true">
            <TriangleAlert size={17} strokeWidth={2} />
          </span>
          <div>
            <span>排障代码</span>
            <code>{failure.code}</code>
          </div>
        </div>
        <ol>
          {failure.checks.map((check) => (
            <li key={check}>{check}</li>
          ))}
        </ol>
        <div className="sr-failure-foot">
          <span>
            仍无法解决时，可以把代码发给管理员。
          </span>
          <button
            type="button"
            className="sr-btn sr-btn-quiet sr-btn-sm"
            onClick={() => {
              onCopy(`RaySpeak 屏幕共享\n${failure.message}\n${failure.code}`)
              setCopied(true)
            }}
          >
            <Copy size={13} strokeWidth={1.9} />
            {copied ? '已复制' : '复制代码'}
          </button>
        </div>
      </div>
    </Modal>
  )
}
