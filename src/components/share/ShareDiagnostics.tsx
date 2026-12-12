import { Copy, RefreshCw } from 'lucide-react'
import { gradeTransport } from '../../share/quality'
import { pathLabel, providerLabel } from '../../share/status'
import type { HostState, LinkStatus, ShareProvider, ViewerState } from '../../share/types'
import type { ShareConfig } from '../../share/config'

function logLevel(line: string): 'error' | 'warn' | 'info' {
  if (/\b(error|fatal|panic|failed)\b|失败|错误|异常/i.test(line)) return 'error'
  if (/\b(warn|warning)\b|警告|超时|重连/i.test(line)) return 'warn'
  return 'info'
}

/**
 * 连接诊断：只在用户展开时才加载（页面用 `React.lazy` 引入），
 * 平时既不占主包体积，也不参与渲染。
 */
export default function ShareDiagnostics({
  link,
  host,
  viewer,
  provider,
  config,
  logs,
  onRefresh,
  onCopyLogs,
}: {
  link: LinkStatus
  host: HostState
  viewer: ViewerState
  provider: ShareProvider
  config: ShareConfig
  logs: string[]
  onRefresh: () => void
  onCopyLogs: () => void
}) {
  const encode = host.encode
  const encodeMbps = encode ? encode.bitrateKbps / 1000 : 0
  const capMbps =
    encode && encode.targetKbps > 0 ? encode.targetKbps / 1000 : 0

  return (
    <div className="share-diag-body">
      <div className="share-diag-grid">
        <span>信令</span>
        <b>{providerLabel(provider)}</b>
        <span>房间</span>
        <b>{link.room || '—'}</b>
        <span>地址</span>
        <b title={link.url || ''}>{link.url || '—'}</b>
        <span>本机 id</span>
        <b>{link.selfId || '—'}</b>
        <span>房主</span>
        <b>{link.hostId || '—'}</b>
        <span>观众</span>
        <b>{host.viewers.length}</b>
        <span>采集方式</span>
        <b>WebView2 原生采集（getDisplayMedia）+ WebRTC 编码</b>
        <span>采集源</span>
        <b>
          {host.stats
            ? `${host.stats.width}×${host.stats.height} · ${host.stats.surface === 'monitor' ? '显示器' : host.stats.surface}`
            : '—'}
        </b>
        <span>采集帧率</span>
        <b>{host.stats ? `${host.stats.fps}fps` : '—'}</b>
        <span>发送缩放</span>
        <b>
          {encode && host.stats && host.stats.width > 0 && encode.width > 0
            ? (() => {
                const scale = encode.width / host.stats!.width
                return scale >= 0.999
                  ? '不缩放（原画）'
                  : `${scale.toFixed(2)}× → ${encode.width}×${encode.height}`
              })()
            : '—'}
        </b>
        <span>编码格式</span>
        <b>{encode?.codec || '—'}</b>
        <span>编码器</span>
        <b>{encode?.encoder || '浏览器未上报'}</b>
        <span>链路重建次数</span>
        <b>{encode ? `${encode.rebuilds ?? 0} 次` : '—'}</b>
        <span>编码耗时</span>
        <b>{encode && encode.encodeMs > 0 ? `${encode.encodeMs.toFixed(1)}ms / 帧` : '—'}</b>
        <span>发送码率</span>
        <b>{encode && encode.bitrateKbps > 0 ? `${encodeMbps.toFixed(1)} Mbps` : '—'}</b>
        <span>编码器目标</span>
        <b>{encode && encode.targetKbps > 0 ? `${capMbps.toFixed(1)} Mbps` : '—'}</b>
        <span>链路可用</span>
        <b>{encode && encode.availableKbps > 0 ? `${(encode.availableKbps / 1000).toFixed(1)} Mbps` : '—'}</b>
        <span>链路评估</span>
        <b>
          {encode && encode.availableKbps > 0
            ? (() => {
                const advice = gradeTransport(
                  encode.availableKbps,
                  config.quality,
                  encode.resolutionChanges,
                  host.stats?.width ?? 0,
                  host.stats?.height ?? 0,
                )
                return advice ? `${advice.label}（${advice.note}）` : '—'
              })()
            : '—'}
        </b>
        <span>观众链路</span>
        <b>
          {host.viewers.some((item) => item.rttMs != null)
            ? host.viewers
                .filter((item) => item.rttMs != null)
                .map((item) => `${pathLabel(item.path)} · ${item.rttMs}ms`)
                .join('，')
            : '—'}
        </b>
        <span>观看链路</span>
        <b>
          {viewer.transport
            ? `${pathLabel(viewer.transport.path)} · ${viewer.transport.rttMs}ms · ${viewer.transport.lostPercent}%`
            : '—'}
        </b>
      </div>
      <div className="share-diag-actions">
        <button className="ghost-btn" onClick={onRefresh}>
          <RefreshCw size={12} /> 刷新状态
        </button>
        <button className="ghost-btn" onClick={onCopyLogs}>
          <Copy size={12} /> 复制日志
        </button>
      </div>
      <div className="share-log">
        {logs.length === 0 && <div className="share-log-line">暂无日志</div>}
        {logs.slice(-30).map((line, index) => (
          <div key={`${index}-${line.slice(0, 12)}`} className={`share-log-line ${logLevel(line)}`}>
            {line}
          </div>
        ))}
      </div>
    </div>
  )
}
