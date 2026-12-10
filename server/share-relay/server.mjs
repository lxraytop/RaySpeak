#!/usr/bin/env node
// RaySpeak 屏幕共享自建中继（零依赖参考实现）。
//
// 作用只有一个：给同一房间的客户端**转发信令字符串**。
// 它看不到、也解不开 WebRTC 画面；房间成员与对端标识都由它分配。
// 线协议与房主自带的 Rust 服务端完全一致（`{op:...}` 帧），见 docs/SHARE_RELAY.md。
// 客户端在 src-tauri/src/share/signal.rs（房主）与同一份协议（观众）。
//
// 用法：
//   node server/share-relay/server.mjs
//   PORT=8787 SHARE_RELAY_TOKEN=secret node server/share-relay/server.mjs
//
// 放在 nginx/caddy 后面时记得转发 Upgrade 头，并把客户端地址写成 wss://。

import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

const PORT = Number(process.env.PORT || 8787)
const HOST = process.env.HOST || '0.0.0.0'
const TOKEN = process.env.SHARE_RELAY_TOKEN || ''
const MAX_ROOM = Number(process.env.SHARE_RELAY_MAX_ROOM || 24)
const MAX_PAYLOAD = 256 * 1024
const HELLO_TIMEOUT_MS = 10_000
const RATE_LIMIT = 80

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const rooms = new Map()

const log = (...args) => console.log(new Date().toISOString(), ...args)

function peerId() {
  return randomBytes(5).toString('hex')
}

function roomOf(name) {
  let room = rooms.get(name)
  if (!room) {
    room = new Set()
    rooms.set(name, room)
  }
  return room
}

function rosterOf(room, me) {
  return [...room]
    .filter((client) => client.ready)
    .map((client) => ({
      id: client.id,
      name: client.name,
      role: client.role,
      me: client.id === me,
    }))
    .sort((a, b) => (a.role !== 'host') - (b.role !== 'host') || a.name.localeCompare(b.name))
}

function pushRoster(room) {
  for (const client of room) {
    client.send({ op: 'roster', peers: rosterOf(room, client.id) })
  }
}

function encodeFrame(opcode, payload) {
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.alloc(2)
    header[1] = length
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  header[0] = 0x80 | opcode
  return Buffer.concat([header, payload])
}

class Client {
  constructor(socket) {
    this.socket = socket
    this.id = peerId()
    this.name = 'RaySpeak'
    this.role = 'viewer'
    this.room = null
    this.ready = false
    this.buffer = Buffer.alloc(0)
    this.fragments = []
    this.fragmentOpcode = 0
    this.stamps = { at: Date.now(), count: 0 }
    this.helloDeadline = setTimeout(() => {
      if (!this.ready) this.close(1008, 'hello timeout')
    }, HELLO_TIMEOUT_MS)
    socket.on('data', (chunk) => this.onData(chunk))
    socket.on('error', () => this.destroy())
    socket.on('close', () => this.destroy())
  }

  sendText(text) {
    if (this.socket.destroyed) return
    try {
      this.socket.write(encodeFrame(0x1, Buffer.from(text, 'utf8')))
    } catch {
      this.destroy()
    }
  }

  send(obj) {
    this.sendText(JSON.stringify(obj))
  }

  close(code, reason) {
    if (this.socket.destroyed) return
    const body = Buffer.alloc(2 + Buffer.byteLength(reason || ''))
    body.writeUInt16BE(code, 0)
    body.write(reason || '', 2)
    try {
      this.socket.write(encodeFrame(0x8, body))
    } catch {
      /* 已经断开 */
    }
    this.socket.end()
    this.destroy()
  }

  destroy() {
    clearTimeout(this.helloDeadline)
    if (this.room) {
      this.room.delete(this)
      pushRoster(this.room)
      if (this.room.size === 0) rooms.delete(this.roomName)
      this.room = null
    }
    this.ready = false
    this.socket.destroy()
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (this.buffer.length >= 2) {
      const first = this.buffer[0]
      const second = this.buffer[1]
      const fin = (first & 0x80) !== 0
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (this.buffer.length < 4) return
        length = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (this.buffer.length < 10) return
        const big = this.buffer.readBigUInt64BE(2)
        if (big > BigInt(MAX_PAYLOAD)) return this.close(1009, 'frame too large')
        length = Number(big)
        offset = 10
      }
      if (length > MAX_PAYLOAD) return this.close(1009, 'frame too large')
      const maskOffset = offset
      if (masked) offset += 4
      if (this.buffer.length < offset + length) return
      const mask = masked ? this.buffer.subarray(maskOffset, maskOffset + 4) : null
      const payload = Buffer.from(this.buffer.subarray(offset, offset + length))
      if (mask) {
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4]
      }
      this.buffer = this.buffer.subarray(offset + length)
      this.onFrame(fin, opcode, payload)
    }
  }

  onFrame(fin, opcode, payload) {
    if (opcode === 0x8) return this.close(1000, 'bye')
    if (opcode === 0x9) return this.socket.write(encodeFrame(0xa, payload))
    if (opcode === 0xa) return
    if (opcode === 0x0) {
      // 分片续帧：把内容拼到上一段后面。
      this.fragments.push(payload)
      if (!fin) return
      const full = Buffer.concat(this.fragments)
      const type = this.fragmentOpcode
      this.fragments = []
      if (type === 0x1) this.onMessage(full.toString('utf8'))
      return
    }
    if (!fin) {
      this.fragments = [payload]
      this.fragmentOpcode = opcode
      return
    }
    if (opcode === 0x1) this.onMessage(payload.toString('utf8'))
  }

  allowed() {
    const now = Date.now()
    if (now - this.stamps.at > 1000) {
      this.stamps = { at: now, count: 0 }
    }
    this.stamps.count += 1
    return this.stamps.count <= RATE_LIMIT
  }

  onMessage(raw) {
    if (!this.allowed()) return this.close(1008, 'too many messages')
    let message
    try {
      message = JSON.parse(raw)
    } catch {
      return
    }
    if (!message || typeof message.op !== 'string') return

    if (message.op === 'join') {
      if (this.ready) return
      // 自建中继用同一个 `pin` 字段承载访问口令（与服务端的 SHARE_RELAY_TOKEN 对齐），
      // 房主不设口令时留空即可。房间 PIN 与中继口令在自建场景下是同一个东西。
      if (TOKEN && message.pin !== TOKEN) {
        this.send({ op: 'error', code: 'room/pin', message: '中继口令不正确' })
        return this.close(1008, 'unauthorized')
      }
      const roomName = String(message.room || 'lobby').slice(0, 32)
      const role = message.role === 'host' ? 'host' : 'viewer'
      // 观众不能凭空建房间：房间必须已有共享者。否则观众会「加入成功」却什么也看不到，
      // 界面上只能得到一个空房间 —— 这正是「明明连上了却用不了」的典型表现。
      if (role === 'viewer') {
        const existing = rooms.get(roomName)
        const hostClient = existing && [...existing].find((client) => client.ready && client.role === 'host')
        if (!hostClient) {
          this.send({ op: 'error', code: 'room/unknown', message: '房间里没有共享者，先让房主开始共享' })
          return this.close(1008, 'no host')
        }
      }
      const room = roomOf(roomName)
      if (role === 'host' && [...room].some((client) => client.ready && client.role === 'host')) {
        this.send({ op: 'error', code: 'room/host-exists', message: '房间里已经有房主' })
        return this.close(1008, 'host exists')
      }
      if (room.size >= MAX_ROOM) {
        this.send({ op: 'error', code: 'room/full', message: `房间已满（${MAX_ROOM}）` })
        return this.close(1008, 'room full')
      }
      this.roomName = roomName
      this.room = room
      this.name = String(message.name || 'RaySpeak').slice(0, 24)
      this.role = role
      this.ready = true
      clearTimeout(this.helloDeadline)
      room.add(this)
      const host = [...room].find((client) => client.ready && client.role === 'host')
      this.send({
        op: 'welcome',
        self: this.id,
        host: host ? host.id : '',
        peers: rosterOf(room, this.id),
      })
      pushRoster(room)
      log(`join ${roomName} ${this.id} ${this.name} (${this.role}, ${room.size})`)
      return
    }

    if (!this.ready) return

    if (message.op === 'ping') {
      this.send({ op: 'pong' })
      return
    }

    if (message.op === 'pong') return

    if (message.op === 'signal') {
      const data = typeof message.data === 'string' ? message.data : ''
      if (!data || data.length > MAX_PAYLOAD) return
      const to = typeof message.to === 'string' ? message.to : '*'
      for (const client of this.room) {
        if (client === this || !client.ready) continue
        if (to !== '*' && to !== client.id) continue
        client.send({ op: 'signal', from: this.id, data })
      }
      return
    }

    if (message.op === 'leave') {
      this.close(1000, 'bye')
    }

    if (message.op === 'leave') {
      this.close(1000, 'bye')
    }
  }
}

function acceptKey(key) {
  return createHash('sha1').update(key + WS_GUID).digest('base64')
}

const server = createServer((request, response) => {
  if (request.url === '/' || request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        ok: true,
        rooms: rooms.size,
        clients: [...rooms.values()].reduce((sum, room) => sum + room.size, 0),
      }),
    )
    return
  }
  response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
  response.end('RaySpeak share relay: connect with WebSocket on /ws')
})

server.on('upgrade', (request, socket) => {
  const key = request.headers['sec-websocket-key']
  if (!key || String(request.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.destroy()
    return
  }
  const url = new URL(request.url || '/ws', 'http://relay')
  if (url.pathname !== '/ws' && url.pathname !== '/') {
    socket.destroy()
    return
  }
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(String(key))}`,
      '\r\n',
    ].join('\r\n'),
  )
  socket.setNoDelay(true)
  new Client(socket)
})

server.listen(PORT, HOST, () => {
  log(`RaySpeak 共享中继已启动：ws://${HOST}:${PORT}/ws`)
  if (TOKEN) log('已启用口令校验（SHARE_RELAY_TOKEN）')
  else log('未设置 SHARE_RELAY_TOKEN：任何能连上的人都能加入房间')
})
