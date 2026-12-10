#!/usr/bin/env node
// 中继自测：起一个临时服务端，用 Node 自带的 WebSocket 客户端走一遍真实协议。
//
//   node server/share-relay/selftest.mjs
//
// 覆盖：join/welcome → 成员表 → 一对一信令 → 广播信令 → 心跳 → 房主独占 → 离开后成员表更新。

import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

const PORT = 8899
const TOKEN = 'selftest-token'
const URL_BASE = `ws://127.0.0.1:${PORT}/ws`

function waitFor(socket, predicate, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for message')), timeout)
    const onMessage = (event) => {
      let message
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (!predicate(message)) return
      clearTimeout(timer)
      socket.removeEventListener('message', onMessage)
      resolve(message)
    }
    socket.addEventListener('message', onMessage)
  })
}

function connect(room, name, role = 'viewer', token = TOKEN) {
  const socket = new WebSocket(URL_BASE)
  const opened = new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(new Error('connect failed')), { once: true })
  })
  return opened.then(() => {
    socket.send(JSON.stringify({ op: 'join', room, role, name, pin: token }))
    return socket
  })
}

const server = spawn(process.execPath, ['server/share-relay/server.mjs'], {
  env: { ...process.env, PORT: String(PORT), SHARE_RELAY_TOKEN: TOKEN },
  stdio: ['ignore', 'pipe', 'pipe'],
})
server.stdout.on('data', (chunk) => process.stdout.write(`[relay] ${chunk}`))
server.stderr.on('data', (chunk) => process.stderr.write(`[relay:err] ${chunk}`))

const failures = []
function check(name, ok) {
  if (ok) console.log(`  ok   ${name}`)
  else {
    console.log(`  FAIL ${name}`)
    failures.push(name)
  }
}

try {
  await sleep(600)

  const host = await connect('room-a', '主机', 'host')
  const hostReady = await waitFor(host, (m) => m.op === 'welcome')
  check('房主收到 welcome 与自身 id', typeof hostReady.self === 'string' && hostReady.self.length > 0)

  const viewer = await connect('room-a', '观众', 'viewer')
  const viewerReady = await waitFor(viewer, (m) => m.op === 'welcome')
  check('观众在 welcome 里看到房主', viewerReady.peers.some((p) => p.id === hostReady.self))

  host.send(
    JSON.stringify({
      op: 'signal',
      to: viewerReady.self,
      data: JSON.stringify({ t: 'announce', s: 'demo' }),
    }),
  )
  const unicast = await waitFor(viewer, (m) => m.op === 'signal')
  check('一对一信令带上发送者 id', unicast.from === hostReady.self)
  check('负载原样转发', JSON.parse(unicast.data).s === 'demo')

  viewer.send(JSON.stringify({ op: 'signal', to: '*', data: 'broadcast-text' }))
  const broadcast = await waitFor(host, (m) => m.op === 'signal' && m.data === 'broadcast-text')
  check('广播信令到达其他成员', broadcast.from === viewerReady.self)

  viewer.send(JSON.stringify({ op: 'ping' }))
  const pong = await waitFor(viewer, (m) => m.op === 'pong')
  check('心跳有回应', pong.op === 'pong')

  const intruder = await connect('room-a', '闯入者', 'viewer', 'wrong-token')
  const denied = await waitFor(intruder, (m) => m.op === 'error')
  check('口令错误被拒绝', denied.code === 'room/pin')

  const secondHost = await connect('room-a', '第二个房主', 'host')
  const refused = await waitFor(secondHost, (m) => m.op === 'error')
  check('一个房间只能有一个房主', refused.code === 'room/host-exists')

  // 先挂监听再关连接：成员表是在断开瞬间广播的，晚一步就收不到。
  const rosterWait = waitFor(host, (m) => m.op === 'roster' && m.peers.every((p) => p.id !== viewerReady.self))
  viewer.close()
  const roster = await rosterWait
  check('离开后成员表更新', !roster.peers.some((p) => p.id === viewerReady.self))

  host.close()
} catch (error) {
  failures.push(String(error))
  console.error('selftest error:', error)
} finally {
  server.kill()
}

if (failures.length) {
  console.error(`\n${failures.length} 项失败`)
  process.exit(1)
}
console.log('\n中继自测通过')
