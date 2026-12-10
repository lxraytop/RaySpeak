import { useCallback, useEffect, useRef, useState } from 'react'
import {
  errorText,
  listenEvent,
  protocol,
  type AppShareStatusDto,
  type AppShareTargetDto,
} from '../protocol'

interface Options {
  connected: boolean
  demoMode: boolean
  /** 0..150；传了就把变化即时下发到后端增益（两处界面共用同一条路径） */
  volume?: number
  onToast?: (message: string) => void
}

export interface AppShareController {
  targets: AppShareTargetDto[]
  status: AppShareStatusDto | null
  loading: boolean
  busy: boolean
  error: string | null
  running: boolean
  refresh: () => Promise<void>
  start: (pid: number | null, name: string) => Promise<boolean>
  stop: () => Promise<void>
}

/**
 * 应用音频共享的共用状态：设置页的详细卡片和语音条上的快捷入口都走这里，
 * 避免两处各自拉列表/轮询状态、显示出不一致的共享状态。
 */
export function useAppShare({ connected, demoMode, volume, onToast }: Options): AppShareController {
  const [targets, setTargets] = useState<AppShareTargetDto[]>([])
  const [status, setStatus] = useState<AppShareStatusDto | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const toastRef = useRef(onToast)
  toastRef.current = onToast

  const refresh = useCallback(async () => {
    if (demoMode) return
    setLoading(true)
    try {
      const list = await protocol.appShareTargets()
      setTargets(Array.isArray(list) ? list : [])
      setError(null)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setLoading(false)
    }
  }, [demoMode])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // 音量即时下发：后端只乘一个系数，不会重建采集，拖滑杆可以连续发。
  // 之前这段逻辑只写在设置页卡片里，于是语音条浮层拖滑杆时只有百分比在动，
  // 后端增益一直是旧值（听起来就是「调了没反应」）。
  useEffect(() => {
    if (demoMode || volume === undefined) return
    const gain = Math.max(0, Math.min(1.5, volume / 100))
    void protocol.appShareSetVolume(gain).catch(() => {})
  }, [demoMode, volume])

  const pull = useCallback(async () => {
    try {
      setStatus(await protocol.appShareStatus())
    } catch {
      /* 后端未就绪时忽略：界面继续显示上一次状态 */
    }
  }, [])

  // 轮询而不是订阅逐帧电平：这里只需要「是否在共享 / 目标名 / 异常」。
  useEffect(() => {
    if (demoMode || !connected) {
      setStatus(null)
      return
    }
    void pull()
    const timer = window.setInterval(() => {
      void pull()
    }, 1200)
    return () => window.clearInterval(timer)
  }, [demoMode, connected, pull])

  // 采集线程中途出错（目标被独占、设备被拔掉）不经过命令返回值，只能靠事件。
  useEffect(() => {
    if (demoMode) return
    let off: (() => void) | undefined
    let disposed = false
    void listenEvent<{ state: string; message?: string }>('ts://app-share', (event) => {
      if (event.state === 'error' && event.message) {
        setError(event.message)
        toastRef.current?.(event.message)
      }
      void pull()
    }).then((remove) => {
      if (disposed) remove()
      else off = remove
    })
    return () => {
      disposed = true
      off?.()
    }
  }, [demoMode, pull])

  const start = useCallback(async (pid: number | null, name: string) => {
    setBusy(true)
    setError(null)
    try {
      await protocol.appShareStart(pid, name)
      setStatus(await protocol.appShareStatus())
      return true
    } catch (cause) {
      const message = errorText(cause)
      setError(message)
      toastRef.current?.(message)
      return false
    } finally {
      setBusy(false)
    }
  }, [])

  const stop = useCallback(async () => {
    setBusy(true)
    try {
      await protocol.appShareStop()
      setStatus(await protocol.appShareStatus())
    } catch (cause) {
      toastRef.current?.(errorText(cause))
    } finally {
      setBusy(false)
    }
  }, [])

  return {
    targets,
    status,
    loading,
    busy,
    error,
    running: Boolean(status?.running),
    refresh,
    start,
    stop,
  }
}
