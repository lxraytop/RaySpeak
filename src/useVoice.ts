import { useEffect, useRef } from 'react'
import type { Client } from './types'
import { protocol, type VoiceEvent } from './protocol'
import { CAPTURE_PROCESSOR, CAPTURE_WORKLET_SOURCE } from './audio/captureWorklet'

// 前端只负责两件事：
//   1. WebView 回退采集：把 AudioWorklet 的 PCM 原样交给 Rust（门控/编码/发包在后端）；
//   2. 播放：Opus 解码、抖动缓冲、混音与音量。
// 火山 veRTC 链路不在这里采集，麦克风由后端独占。

function bytesToBase64(bytes: Uint8Array) {
  let binary = ''
  const step = 0x8000
  for (let offset = 0; offset < bytes.length; offset += step) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + step))
  }
  return btoa(binary)
}

function base64ToBytes(text: string) {
  const raw = atob(text)
  const bytes = new Uint8Array(raw.length)
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index)
  return bytes
}

export interface VoiceAudioConfig {
  inputDevice: string
  outputDevice: string
  outputVolume: number
  echoCancel: boolean
  noiseSuppressor: 'off' | 'gate' | 'chromium'
  autoGain: boolean
  jitterBuffer: number
  latencyMode: 'low' | 'balanced' | 'stable'
}

interface Options {
  enabled: boolean
  /** 实际生效的采集后端；webview 时前端才打开麦克风 */
  backend: 'volc' | 'webview'
  muted: boolean
  deafened: boolean
  clients: Client[]
  audio: VoiceAudioConfig
  captureKey: string
  onTalking: (clid: number, talking: boolean) => void
  onAudioError?: (message: string) => void
}

interface PendingSource {
  node: AudioBufferSourceNode
  startAt: number
}

interface PendingPacket {
  data: string
  arrival: number
}

interface Receiver {
  clid: number
  decoder: AudioDecoder
  channels: number
  scheduled: number
  expectedGap: number
  jitter: number
  lastArrival: number
  lastTimestamp: number
  pending: Set<PendingSource>
  pendingPackets: Map<number, PendingPacket>
  nextPacketId: number | null
  gapTimer: number | undefined
  lastPlanes: Float32Array[] | null
  lastRate: number
  fadePending: boolean
  lastAccept: number
}

interface PlaybackEnvelope {
  fadeIn?: number
  fadeOut?: number
  gain?: number
}

const OPUS_VOICE_CODEC = 4
const OPUS_MUSIC_CODEC = 5
const PACKET_ID_MASK = 0xffff
const MAX_BUFFERED_PACKETS = 32
/** 回退链路固定 20 ms 一帧：50 次 IPC/s，后端的缓冲会吸收抖动 */
const WEBVIEW_FRAME_SAMPLES = 960

function packetIdDiff(a: number, b: number) {
  return (((a - b + 0x8000) & PACKET_ID_MASK) - 0x8000)
}

function reorderWindow(audio: VoiceAudioConfig) {
  return audio.latencyMode === 'low' ? 30 : audio.latencyMode === 'stable' ? 100 : 60
}

function isOpusCodec(codec: number) {
  return codec === OPUS_VOICE_CODEC || codec === OPUS_MUSIC_CODEC
}

function playbackTarget(audio: VoiceAudioConfig, jitterMs: number) {
  const mode = audio.latencyMode === 'low' ? 0.6 : audio.latencyMode === 'stable' ? 1.6 : 1
  const base = Math.max(20, audio.jitterBuffer) * mode
  const ms = Math.min(420, Math.max(30, base + jitterMs * 2.5))
  return ms / 1000
}

export function useVoice({
  enabled,
  backend,
  deafened,
  clients,
  audio,
  captureKey,
  onTalking,
  onAudioError,
}: Options) {
  const audioRef = useRef(audio)
  audioRef.current = audio
  const deafenedRef = useRef(deafened)
  deafenedRef.current = deafened
  const gainsRef = useRef(new Map<number, GainNode>())
  const streamRef = useRef<MediaStream | null>(null)
  const contextRef = useRef<AudioContext | null>(null)
  const masterRef = useRef<GainNode | null>(null)
  const receiversRef = useRef(new Map<number, Receiver>())
  const unsupportedCodecRef = useRef(false)
  const lastVoiceRef = useRef(new Map<number, number>())
  const talkingRef = useRef(new Set<number>())

  useEffect(() => {
    const context = contextRef.current
    const master = masterRef.current
    if (!context) return
    if (master) {
      master.gain.setTargetAtTime(
        Math.max(0, Math.min(1, audio.outputVolume / 100)),
        context.currentTime,
        0.03,
      )
    }
    for (const client of clients) {
      if (!client.clid) continue
      const gain = gainsRef.current.get(client.clid)
      if (!gain) continue
      const value =
        deafened || client.localMuted ? 0 : Math.max(0, Math.min(2, client.volume / 100))
      gain.gain.setTargetAtTime(value, context.currentTime, 0.03)
    }
  }, [clients, deafened, audio.outputVolume])

  useEffect(() => {
    const context = contextRef.current as (AudioContext & { setSinkId?: (id: string) => Promise<void> }) | null
    if (!context?.setSinkId) return
    void context.setSinkId(audio.outputDevice || '').catch(() => {})
  }, [audio.outputDevice])

  useEffect(() => {
    if (!enabled) return
    let disposed = false
    let decoderTimer: number | undefined
    let context: AudioContext | null = null
    let captureNode: AudioWorkletNode | null = null
    const config = audioRef.current

    let handleDecoded: (receiver: Receiver, audioData: AudioData, ctx: AudioContext) => void

    const teardown = () => {
      disposed = true
      if (decoderTimer) window.clearInterval(decoderTimer)
      captureNode?.port.close()
      streamRef.current?.getTracks().forEach((track) => track.stop())
      streamRef.current = null
      for (const receiver of receiversRef.current.values()) {
        if (receiver.gapTimer) window.clearTimeout(receiver.gapTimer)
        for (const pending of receiver.pending) {
          try {
            pending.node.stop()
          } catch {
            /* already stopped */
          }
        }
        try {
          receiver.decoder.close()
        } catch {
          /* already closed */
        }
      }
      receiversRef.current.clear()
      gainsRef.current.clear()
      lastVoiceRef.current.clear()
      talkingRef.current.clear()
      masterRef.current = null
      if (context) void context.close()
      contextRef.current = null
      void protocol.setVoiceEnabled(false).catch(() => {})
    }

    const requestMic = async () => {
      const base: MediaTrackConstraints = {
        channelCount: 1,
        echoCancellation: config.echoCancel,
        noiseSuppression: config.noiseSuppressor === 'chromium',
        autoGainControl: config.autoGain,
      }
      if (config.inputDevice) {
        try {
          return await navigator.mediaDevices.getUserMedia({
            audio: { ...base, deviceId: { exact: config.inputDevice } },
            video: false,
          })
        } catch {
          /* fall back to the system default device */
        }
      }
      return navigator.mediaDevices.getUserMedia({ audio: base, video: false })
    }

    // WebView 回退：只把 PCM 交给后端，降噪/门控/编码全部在 Rust 侧统一处理。
    const openCapture = async () => {
      const stream = await requestMic()
      if (disposed || !context) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }
      streamRef.current = stream
      const moduleUrl = URL.createObjectURL(
        new Blob([CAPTURE_WORKLET_SOURCE], { type: 'application/javascript' }),
      )
      await context.audioWorklet.addModule(moduleUrl)
      URL.revokeObjectURL(moduleUrl)
      const source = context.createMediaStreamSource(stream)
      captureNode = new AudioWorkletNode(context, CAPTURE_PROCESSOR, {
        processorOptions: {
          frameSize: WEBVIEW_FRAME_SAMPLES,
          channels: 1,
          // 处理链在 Rust 侧（高通/噪声门），这里只做采样切片。
          highPass: false,
          gateEnabled: false,
        },
      })
      const silentSink = context.createGain()
      silentSink.gain.value = 0
      source.connect(captureNode)
      captureNode.connect(silentSink)
      silentSink.connect(context.destination)
      captureNode.port.onmessage = (event: MessageEvent) => {
        if (disposed) return
        const payload = event.data as { frame: ArrayBuffer }
        if (!payload?.frame) return
        const bytes = new Uint8Array(payload.frame)
        void protocol.audioPushFrame(bytesToBase64(bytes)).catch(() => {})
      }
    }

    const start = async () => {
      unsupportedCodecRef.current = false
      try {
        context = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' })
      } catch {
        context = new AudioContext({ latencyHint: 'interactive' })
      }
      contextRef.current = context
      if (context.state === 'suspended') {
        await context.resume().catch(() => {})
      }
      const sink = context as AudioContext & { setSinkId?: (id: string) => Promise<void> }
      if (sink.setSinkId) {
        await sink.setSinkId(config.outputDevice || '').catch(() => {})
      }
      const master = context.createGain()
      master.gain.value = Math.max(0, Math.min(1, config.outputVolume / 100))
      master.connect(context.destination)
      masterRef.current = master

      if (backend === 'webview') {
        try {
          await openCapture()
        } catch {
          onAudioError?.('无法访问麦克风，请检查设备与系统权限')
        }
      }
      void protocol.setVoiceEnabled(true).catch(() => {})

      decoderTimer = window.setInterval(() => {
        const now = performance.now()
        for (const [clid, stamp] of lastVoiceRef.current) {
          const active = now - stamp < 650
          if (active && !talkingRef.current.has(clid)) {
            talkingRef.current.add(clid)
            onTalking(clid, true)
          } else if (!active && talkingRef.current.has(clid)) {
            talkingRef.current.delete(clid)
            onTalking(clid, false)
          }
        }
      }, 220)
    }

    const enqueueBuffer = (
      receiver: Receiver,
      planes: Float32Array[],
      rate: number,
      ctx: AudioContext,
      envelope?: PlaybackEnvelope,
    ) => {
      const channels = planes.length
      if (!channels) return
      const frames = planes[0].length
      if (!frames) return
      const now = ctx.currentTime
      const target = playbackTarget(audioRef.current, receiver.jitter)
      if (receiver.scheduled > 0 && receiver.scheduled - now > Math.max(target * 2.5, 0.3)) {
        for (const pending of receiver.pending) {
          if (pending.startAt > now) {
            try {
              pending.node.stop()
            } catch {
              /* already stopped */
            }
            receiver.pending.delete(pending)
          }
        }
        receiver.scheduled = 0
      }
      const continuous = receiver.scheduled > now
      // 起播/重同步时加一个很短的淡入，避免从任意波形突然开始产生爆音。
      const fadeIn = Math.min(frames, Math.round(Math.max(envelope?.fadeIn ?? 0, continuous ? 0 : 0.008) * rate))
      const fadeOut = Math.min(frames, Math.round((envelope?.fadeOut ?? 0) * rate))
      const level = envelope?.gain ?? 1
      const audioBuffer = ctx.createBuffer(channels, frames, rate)
      for (let channel = 0; channel < channels; channel += 1) {
        const source = planes[channel]
        const targetChannel = audioBuffer.getChannelData(channel)
        if (level === 1 && fadeIn === 0 && fadeOut === 0) {
          targetChannel.set(source)
          continue
        }
        for (let i = 0; i < frames; i += 1) {
          let value = source[i] * level
          if (fadeIn > 0 && i < fadeIn) value *= i / fadeIn
          if (fadeOut > 0 && i >= frames - fadeOut) value *= (frames - i - 1) / fadeOut
          targetChannel[i] = value
        }
      }
      let gain = gainsRef.current.get(receiver.clid)
      if (!gain) {
        gain = ctx.createGain()
        gain.connect(masterRef.current ?? ctx.destination)
        gainsRef.current.set(receiver.clid, gain)
      }
      const startAt = continuous ? receiver.scheduled : now + target
      const source = ctx.createBufferSource()
      source.buffer = audioBuffer
      source.connect(gain)
      const entry: PendingSource = { node: source, startAt }
      receiver.pending.add(entry)
      source.onended = () => receiver.pending.delete(entry)
      source.start(startAt)
      receiver.scheduled = startAt + audioBuffer.duration
    }

    handleDecoded = (receiver, audioData, ctx) => {
      if (disposed) {
        audioData.close()
        return
      }
      const sampleRate = audioData.sampleRate || 48000
      const frames = audioData.numberOfFrames
      const channels = Math.max(1, audioData.numberOfChannels || receiver.channels)
      const planes: Float32Array[] = []
      try {
        for (let channel = 0; channel < channels; channel += 1) {
          const plane = new Float32Array(frames)
          audioData.copyTo(plane, { planeIndex: channel, format: 'f32-planar' })
          planes.push(plane)
        }
      } catch {
        audioData.close()
        return
      }
      audioData.close()
      if (deafenedRef.current) {
        receiver.scheduled = 0
        return
      }
      receiver.lastPlanes = planes
      receiver.lastRate = sampleRate
      const fadeIn = receiver.fadePending ? 0.01 : 0
      receiver.fadePending = false
      enqueueBuffer(receiver, planes, sampleRate, ctx, { fadeIn })
    }

    const createReceiver = (clid: number, channels: number, ctx: AudioContext): Receiver | null => {
      let receiver: Receiver | null = null
      try {
        const decoder = new AudioDecoder({
          output: (audioData) => {
            if (receiver) handleDecoded(receiver, audioData, ctx)
            else audioData.close()
          },
          error: () => {
            const current = receiversRef.current.get(clid)
            if (current && current.decoder === decoder) {
              receiversRef.current.delete(clid)
              try {
                current.decoder.close()
              } catch {
                /* already closed */
              }
            }
          },
        })
        receiver = {
          clid,
          decoder,
          channels,
          scheduled: 0,
          expectedGap: 20,
          jitter: 0,
          lastArrival: 0,
          lastTimestamp: 0,
          pending: new Set(),
          pendingPackets: new Map(),
          nextPacketId: null,
          gapTimer: undefined,
          lastPlanes: null,
          lastRate: 48000,
          fadePending: true,
          lastAccept: 0,
        }
        decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: channels })
        return receiver
      } catch {
        return null
      }
    }

    const concealGap = (receiver: Receiver, missing: number, ctx: AudioContext) => {
      if (!receiver.lastPlanes || !receiver.lastPlanes.length || receiver.lastRate <= 0) {
        receiver.fadePending = true
        return
      }
      const repeats = Math.min(missing, 3)
      for (let index = 0; index < repeats; index += 1) {
        enqueueBuffer(receiver, receiver.lastPlanes, receiver.lastRate, ctx, {
          gain: Math.pow(0.55, index + 1),
          fadeOut: 0.012,
        })
      }
      receiver.fadePending = true
    }

    const decodePacket = (receiver: Receiver, packet: PendingPacket) => {
      const gap = receiver.lastArrival ? packet.arrival - receiver.lastArrival : 0
      if (gap > 0 && gap < 500) {
        const deviation = Math.abs(gap - receiver.expectedGap)
        receiver.jitter = receiver.jitter * 0.85 + deviation * 0.15
        receiver.expectedGap = receiver.expectedGap * 0.9 + gap * 0.1
      } else if (gap >= 500) {
        receiver.scheduled = 0
        receiver.expectedGap = 20
        receiver.jitter = 0
        receiver.fadePending = true
      }
      receiver.lastArrival = packet.arrival
      receiver.lastTimestamp = (receiver.lastTimestamp + 20000) >>> 0
      try {
        receiver.decoder.decode(
          new EncodedAudioChunk({
            type: 'key',
            timestamp: receiver.lastTimestamp,
            data: base64ToBytes(packet.data),
          }),
        )
      } catch {
        return
      }
      lastVoiceRef.current.set(receiver.clid, packet.arrival)
    }

    const drainReceiver = (receiver: Receiver, force: boolean) => {
      if (disposed || !context) return
      for (;;) {
        if (receiver.nextPacketId === null) {
          receiver.pendingPackets.clear()
          return
        }
        const expected = receiver.nextPacketId
        const packet = receiver.pendingPackets.get(expected)
        if (packet) {
          receiver.pendingPackets.delete(expected)
          receiver.nextPacketId = (expected + 1) & PACKET_ID_MASK
          decodePacket(receiver, packet)
          continue
        }
        if (receiver.pendingPackets.size === 0) {
          if (receiver.gapTimer) {
            window.clearTimeout(receiver.gapTimer)
            receiver.gapTimer = undefined
          }
          return
        }
        const now = performance.now()
        let oldest = now
        for (const pending of receiver.pendingPackets.values()) {
          if (pending.arrival < oldest) oldest = pending.arrival
        }
        const wait = reorderWindow(audioRef.current)
        if (!force && now - oldest < wait) {
          if (!receiver.gapTimer) {
            receiver.gapTimer = window.setTimeout(() => {
              receiver.gapTimer = undefined
              if (receiversRef.current.get(receiver.clid) === receiver) drainReceiver(receiver, true)
            }, Math.max(1, wait - (now - oldest)))
          }
          return
        }
        let nextId: number | null = null
        let best = 0x8000
        for (const id of receiver.pendingPackets.keys()) {
          const diff = packetIdDiff(id, expected)
          if (diff > 0 && diff < best) {
            best = diff
            nextId = id
          }
        }
        if (nextId === null) {
          receiver.pendingPackets.clear()
          return
        }
        // 丢包：重复上一帧并逐渐衰减，再把后续包接上，避免硬切产生爆音。
        concealGap(receiver, Math.min(best, 6), context)
        receiver.nextPacketId = nextId
      }
    }

    const onVoice = (event: Event) => {
      if (disposed || !context) return
      const detail = (event as CustomEvent<VoiceEvent>).detail
      if (!detail?.data) return
      const codec = detail.codec
      if (!isOpusCodec(codec)) {
        if (!unsupportedCodecRef.current) {
          unsupportedCodecRef.current = true
          onAudioError?.('有成员使用 Speex/CELT 语音编码，当前版本无法播放，请对方切换为 Opus')
        }
        return
      }
      const clid = detail.clientId
      const channels = codec === OPUS_MUSIC_CODEC ? 2 : 1
      let receiver = receiversRef.current.get(clid)
      if (receiver && receiver.channels !== channels) {
        for (const pending of receiver.pending) {
          try {
            pending.node.stop()
          } catch {
            /* already stopped */
          }
        }
        if (receiver.gapTimer) window.clearTimeout(receiver.gapTimer)
        try {
          receiver.decoder.close()
        } catch {
          /* already closed */
        }
        receiversRef.current.delete(clid)
        receiver = undefined
      }
      if (!receiver) {
        const created = createReceiver(clid, channels, context)
        if (!created) return
        receiver = created
        receiversRef.current.set(clid, receiver)
      }
      const packetId = (detail.packetId ?? 0) & PACKET_ID_MASK
      const arrival = performance.now()
      if (receiver.lastAccept && arrival - receiver.lastAccept > 1000) {
        receiver.nextPacketId = packetId
        receiver.pendingPackets.clear()
        receiver.fadePending = true
      }
      receiver.lastAccept = arrival
      if (receiver.nextPacketId === null) receiver.nextPacketId = packetId
      if (packetIdDiff(packetId, receiver.nextPacketId) < 0) return
      if (!receiver.pendingPackets.has(packetId)) {
        receiver.pendingPackets.set(packetId, { data: detail.data, arrival })
      }
      if (receiver.pendingPackets.size > MAX_BUFFERED_PACKETS) {
        const keep = receiver.pendingPackets.get(packetId)
        receiver.pendingPackets.clear()
        if (keep) receiver.pendingPackets.set(packetId, keep)
        receiver.nextPacketId = packetId
        receiver.fadePending = true
      }
      drainReceiver(receiver, false)
    }

    window.addEventListener('rayspeak:voice', onVoice)
    void start()

    return () => {
      window.removeEventListener('rayspeak:voice', onVoice)
      teardown()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, backend, captureKey])
}
