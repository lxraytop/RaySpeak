import { useEffect, useRef, useState } from 'react'
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  DoorOpen,
  Globe2,
  Loader2,
  LockKeyhole,
  MonitorUp,
  SlidersHorizontal,
  TriangleAlert,
  Users,
  WifiOff,
} from 'lucide-react'
import { Avatar } from '../Avatar'
import type { ShareConfig } from '../../share/config'
import { hostStatus, pathLabel } from '../../share/status'
import type { HostState, LinkStatus, ShareQuality } from '../../share/types'
import { QualityPicker } from './QualityPicker'
import { hueFromString, StatusBadge } from './StudioBits'

function formatElapsed(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const mm = String(minutes).padStart(2, '0')
  const ss = String(seconds).padStart(2, '0')
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])
  return now
}

/**
 * 共享者侧栏。
 *
 * 准备阶段只保留「画质 + 声音 → 开始」这一条主线；开播以后，侧栏的主任务
 * 立刻换成邀请与观众，画质设置收进一个可展开的折叠区。这样同一处始终回答
 * 用户此刻最需要的问题，而不是把四张设置卡片一直堆到屏幕外。
 */
export function HostConsole({
  host,
  link,
  config,
  busy,
  pin,
  inviteCode,
  lanOnly,
  canStart,
  disabledHint,
  onStart,
  onCopyInvite,
  onChangeQuality,
  onLeaveRoom,
}: {
  host: HostState
  link: LinkStatus
  config: ShareConfig
  busy: string
  pin: string
  inviteCode: string
  lanOnly: boolean
  canStart: boolean
  disabledHint?: string
  onStart: () => void
  onCopyInvite: () => Promise<boolean>
  onChangeQuality: (quality: ShareQuality) => void
  onLeaveRoom: () => void
}) {
  const starting = host.phase === 'starting'
  const live = host.phase === 'live' || starting
  const inRoom = link.phase === 'ready' || link.phase === 'listening'
  const now = useNow(host.phase === 'live')
  const session = host.session
  const elapsed = session?.startedAt ? formatElapsed(now - session.startedAt) : '00:00'
  const startBusy = busy === 'start' || starting
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (copiedTimer.current != null) window.clearTimeout(copiedTimer.current)
    },
    [],
  )

  const copyInvite = async () => {
    const ok = await onCopyInvite()
    if (!ok) return
    setCopied(true)
    if (copiedTimer.current != null) window.clearTimeout(copiedTimer.current)
    copiedTimer.current = window.setTimeout(() => setCopied(false), 1800)
  }

  const headline = starting
    ? '正在开启画面'
    : host.phase === 'live'
      ? host.paused
        ? '共享已暂停'
        : '正在共享'
      : host.phase === 'ended'
        ? '本次共享已结束'
        : host.phase === 'error'
          ? '画面没能开始'
          : inRoom
            ? '准备重新开播'
            : '准备开播'

  const sourceName = host.source?.name || session?.sourceName || '当前画面'
  const summaryQuality = session?.quality ?? config.quality
  const summaryAudio = session?.hasAudio ?? config.quality.systemAudio
  const subline = live
    ? starting
      ? '正在准备采集与编码，几秒内就好。'
      : `${sourceName} · 已共享 ${elapsed}`
    : host.phase === 'ended'
      ? inRoom
        ? '房间和邀请码还留着，可以直接再共享一次。'
        : '这次共享已经收尾，随时可以再来一次。'
      : host.phase === 'error'
        ? '查看排障建议后可以重新尝试。'
        : inRoom
          ? `房间 ${link.room || '—'} 还在等你。`
          : '画质、声音定好，点一下就能请朋友入场。'

  return (
    <div className="sr-console-inner">
      <div className="sr-console-head">
        <div className="sr-console-title">
          <span className="sr-kicker">共享控制台</span>
          <h2>{headline}</h2>
        </div>
        <StatusBadge status={hostStatus(host)} />
      </div>
      <p className="sr-console-sub">{subline}</p>

      {link.error && (
        <div className="sr-inline-alert is-danger" role="alert">
          <TriangleAlert size={15} strokeWidth={2} />
          <span>{link.error}</span>
        </div>
      )}

      {live ? (
        <>
          <section className="sr-section sr-invite-section" aria-label="邀请好友">
            <div className="sr-section-head">
              <div className="sr-section-title">
                <span className="sr-section-icon">
                  <Users size={15} strokeWidth={1.9} />
                </span>
                <h3>邀请好友</h3>
              </div>
              <span className="sr-count">最多 {config.maxViewers} 人</span>
            </div>

            <div className="sr-ticket">
              <div className="sr-ticket-main">
                <span>房间号</span>
                <strong>{link.room || '······'}</strong>
              </div>
              <div className="sr-ticket-side">
                <span className={`sr-ticket-tag${pin ? '' : ' is-muted'}`}>
                  <LockKeyhole size={11} strokeWidth={2.1} />
                  {pin ? '含访问口令' : '免口令'}
                </span>
                <span className={`sr-ticket-tag${lanOnly ? ' is-warn' : ''}`}>
                  {lanOnly ? (
                    <WifiOff size={11} strokeWidth={2.1} />
                  ) : (
                    <Globe2 size={11} strokeWidth={2.1} />
                  )}
                  {lanOnly ? '仅同一局域网' : '跨网络可加入'}
                </span>
              </div>
            </div>

            <button
              type="button"
              className="sr-btn sr-btn-primary sr-btn-block"
              disabled={!inviteCode || startBusy}
              onClick={() => void copyInvite()}
            >
              {copied ? (
                <Check size={15} strokeWidth={2.3} />
              ) : (
                <Copy size={15} strokeWidth={1.9} />
              )}
              {copied ? '邀请码已复制' : '复制邀请码'}
            </button>

            {lanOnly && (
              <p className="sr-note is-warn">
                <TriangleAlert size={13} strokeWidth={2} />
                <span>
                  邀请码里是内网地址，只有同一局域网的朋友能连上。跨网络请到「连接与高级设置」切换公网中继。
                </span>
              </p>
            )}

            {inviteCode ? (
              <details className="sr-raw">
                <summary>手动复制邀请码</summary>
                <textarea
                  readOnly
                  rows={2}
                  value={inviteCode}
                  aria-label="邀请码文本"
                  onFocus={(event) => event.currentTarget.select()}
                />
              </details>
            ) : (
              <p className="sr-fine-print">
                {startBusy ? '邀请码正在生成，稍后会自动复制。' : '画面就绪后会在这里生成邀请码。'}
              </p>
            )}
          </section>

          <section className="sr-section sr-audience-section" aria-label="观众">
            <div className="sr-section-head">
              <div className="sr-section-title">
                <span className="sr-section-icon">
                  <Users size={15} strokeWidth={1.9} />
                </span>
                <h3>正在观看</h3>
              </div>
              <span className="sr-count">
                {host.viewers.length} / {config.maxViewers}
              </span>
            </div>

            {host.viewers.length === 0 ? (
              <div className="sr-empty-row">
                <span className="sr-empty-orb" aria-hidden="true">
                  <Users size={17} strokeWidth={1.8} />
                </span>
                <div>
                  <b>还没有人进场</b>
                  <p>把邀请码发给好友，他们开始观看后会出现在这里。</p>
                </div>
              </div>
            ) : (
              <ul className="sr-audience-list">
                {host.viewers.map((viewer) => {
                  const name = viewer.name || '好友'
                  return (
                    <li key={viewer.id}>
                      <Avatar
                        letter={Array.from(name.trim())[0] || '友'}
                        hue={hueFromString(viewer.id + name)}
                        size={34}
                      />
                      <div className="sr-audience-copy">
                        <b>{name}</b>
                        <span>
                          {viewer.state === 'connecting'
                            ? '正在接通画面…'
                            : `${pathLabel(viewer.path)}${
                                viewer.rttMs != null ? ` · ${viewer.rttMs} ms` : ''
                              }`}
                        </span>
                      </div>
                      <div className="sr-audience-rate">
                        {viewer.state === 'watching' && viewer.bitrateKbps > 0 ? (
                          <>
                            <b>{(viewer.bitrateKbps / 1000).toFixed(1)}</b>
                            <span>Mbps</span>
                          </>
                        ) : viewer.state === 'connecting' ? (
                          <Loader2 size={14} className="spin" aria-label="连接中" />
                        ) : (
                          <span>已连接</span>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>

          <details className="sr-fold">
            <summary>
              <span className="sr-fold-icon" aria-hidden="true">
                <SlidersHorizontal size={15} strokeWidth={1.9} />
              </span>
              <span className="sr-fold-copy">
                <b>画质与声音</b>
                <small>
                  {summaryQuality.resolution === 0
                    ? '原画'
                    : `${summaryQuality.resolution}p`}{' '}
                  · {summaryQuality.frameRate} fps ·{' '}
                  {host.audioError
                    ? '系统声音不可用'
                    : summaryAudio
                      ? '含系统声音'
                      : '仅画面'}
                </small>
              </span>
              <ChevronDown size={16} strokeWidth={2} className="sr-fold-caret" aria-hidden="true" />
            </summary>
            <div className="sr-fold-body">
              <QualityPicker
                quality={config.quality}
                disabled={starting}
                audioLocked
                onChange={onChangeQuality}
              />
            </div>
          </details>

          <div className="sr-console-foot">
            <span>
              <DoorOpen size={13} strokeWidth={1.8} />
              房间开着，邀请码持续有效
            </span>
            <button
              type="button"
              className="sr-text-btn is-danger"
              title="会先结束当前共享，再关闭房间"
              onClick={onLeaveRoom}
            >
              结束并离开
            </button>
          </div>
        </>
      ) : (
        <>
          <QualityPicker
            quality={config.quality}
            disabled={startBusy}
            onChange={onChangeQuality}
          />

          <div className="sr-cta">
            {!canStart && disabledHint && !startBusy && (
              <div className="sr-callout is-warn">
                <TriangleAlert size={15} strokeWidth={2} />
                <span>{disabledHint}</span>
              </div>
            )}
            <button
              type="button"
              className="sr-btn sr-btn-primary sr-btn-xl sr-btn-block"
              disabled={!canStart || startBusy}
              onClick={onStart}
            >
              {startBusy ? (
                <Loader2 size={17} className="spin" />
              ) : (
                <MonitorUp size={17} strokeWidth={2} />
              )}
              <span>{startBusy ? '正在准备共享…' : '选择画面并开始共享'}</span>
              {!startBusy && (
                <ArrowUpRight
                  size={17}
                  strokeWidth={2}
                  className="sr-btn-trail"
                  aria-hidden="true"
                />
              )}
            </button>
            <p className="sr-cta-note">
              点击后由系统选择器挑选整屏或单个窗口；画面只分享给你邀请的人，语音频道照常使用。
            </p>
            {inRoom && (
              <button type="button" className="sr-text-btn sr-leave-link" onClick={onLeaveRoom}>
                <DoorOpen size={13} strokeWidth={1.8} />
                离开当前房间
              </button>
            )}
          </div>
        </>
      )}
    </div>
  )
}
