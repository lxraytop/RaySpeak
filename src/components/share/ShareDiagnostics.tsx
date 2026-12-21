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
  const capMbps = encode && encode.targetKbps > 0 ? encode.targetKbps / 1000 : 0
  const guidance =
    encode && encode.availableKbps > 0
      ? gradeTransport(
          encode.availableKbps,
          config.quality,
          encode.resolutionChanges,
          host.stats?.width ?? 0,
          host.stats?.height ?? 0,
        )
      : null
  const rows: Array<[string, string, string?]> = [
    ['信令', providerLabel(provider)],
    ['房间', link.room || '—'],
    ['地址', link.url || '—', link.url || ''],
    ['本机 id', link.selfId || '—'],
    ['房主', link.hostId || '—'],
    ['观众', String(host.viewers.length)],
    ['采集方式', 'WebView2 原生采集（getDisplayMedia）+ WebRTC 编码'],
    [
      '采集源',
      host.stats
        ? `${host.stats.width}×${host.stats.height} · ${
            host.stats.surface === 'monitor' ? '显示器' : host.stats.surface
          }`
        : '—',
    ],
    ['采集帧率', host.stats ? `${host.stats.fps}fps` : '—'],
    [
      '发送缩放',
      encode && host.stats && host.stats.width > 0 && encode.width > 0
        ? encode.width / host.stats.width >= 0.999
          ? '不缩放（原画）'
          : `${(encode.width / host.stats.width).toFixed(2)}× → ${encode.width}×${encode.height}`
        : '—',
    ],
    ['编码格式', encode?.codec || '—'],
    ['编码器', encode?.encoder || '浏览器未上报'],
    ['链路重建次数', encode ? `${encode.rebuilds ?? 0} 次` : '—'],
    ['编码耗时', encode && encode.encodeMs > 0 ? `${encode.encodeMs.toFixed(1)}ms / 帧` : '—'],
    [
      '发送码率',
      encode && encode.bitrateKbps > 0 ? `${encodeMbps.toFixed(1)} Mbps` : '—',
    ],
    [
      '编码器目标',
      encode && encode.targetKbps > 0 ? `${capMbps.toFixed(1)} Mbps` : '—',
    ],
    [
      '链路可用',
      encode && encode.availableKbps > 0
        ? `${(encode.availableKbps / 1000).toFixed(1)} Mbps`
        : '—',
    ],
    ['链路评估', guidance ? `${guidance.label}（${guidance.note}）` : '—'],
    [
      '观众链路',
      host.viewers.some((item) => item.rttMs != null)
        ? host.viewers
            .filter((item) => item.rttMs != null)
            .map((item) => `${pathLabel(item.path)} · ${item.rttMs}ms`)
            .join('，')
        : '—',
    ],
    [
      '观看链路',
      viewer.transport
        ? `${pathLabel(viewer.transport.path)} · ${viewer.transport.rttMs}ms · ${viewer.transport.lostPercent}%`
        : '—',
    ],
  ]

  return (
    <div className="sr-diag-body">
      <div className="sr-diag-grid">
        {rows.map(([label, value, title]) => (
          <div className="sr-diag-row" key={label}>
            <span>{label}</span>
            <b title={title}>{value}</b>
          </div>
        ))}
      </div>
      <div className="sr-diag-actions">
        <button type="button" className="sr-btn sr-btn-quiet sr-btn-sm" onClick={onRefresh}>
          <RefreshCw size={12} strokeWidth={2} />
          刷新状态
        </button>
        <button type="button" className="sr-btn sr-btn-quiet sr-btn-sm" onClick={onCopyLogs}>
          <Copy size={12} strokeWidth={1.9} />
          复制日志
        </button>
      </div>
      <div className="sr-log" role="log" aria-label="连接日志">
        {logs.length === 0 && <div className="sr-log-line">暂无日志</div>}
        {logs.slice(-30).map((line, index) => (
          <div key={`${index}-${line.slice(0, 12)}`} className={`sr-log-line is-${logLevel(line)}`}>
            {line}
          </div>
        ))}
      </div>
    </div>
  )
}
