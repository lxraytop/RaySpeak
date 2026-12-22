# 自建中继（RayShare Relay）

屏幕共享默认由**房主自带信令服务端**（`ws://<房主IP>:7980`）。两台机器不在同一个
局域网时，把这个地址换成一个双方都能访问的 WebSocket 中继——仓库自带零依赖实现，
协议与房主自带的服务端**完全相同**，客户端不需要任何改动。

> 中继只解决「进得了房间」。新版默认另带内置公共 TURN 兜底；若清空 TURN 或公共节点不可用，跨网络打洞失败时画面会一直连接中。
> 完整步骤（nginx/caddy + coturn + 防火墙 + 排错）见 [SHARE_REMOTE.md](SHARE_REMOTE.md)。

## 启动

```bash
# 默认 0.0.0.0:8787/ws
node server/share-relay/server.mjs

# 换端口、加访问口令
PORT=8787 SHARE_RELAY_TOKEN=secret node server/share-relay/server.mjs
```

放在 nginx / caddy 后面时记得转发 `Upgrade` 与 `Connection` 头，并把客户端地址写成
`wss://`：

```
location /ws {
  proxy_pass http://127.0.0.1:8787;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_read_timeout 3600s;
}
```

设置 `SHARE_RELAY_TOKEN` 后，这个口令就是加入房间时填的 **房间 PIN**（同一个字段）。
也可以在服务端前加一层 HTTP 鉴权，或直接限制来源 IP。

## 客户端怎么用

1. 共享页「房间 → 信令方式」选择**自建中继**；
2. 填 `wss://你的域名/ws`（设置页同一个字段：`relayUrl`）；
3. 房主照常「开始共享」，此时邀请码里的地址会变成中继地址；
4. 观众粘邀请码即可（房间号、PIN 都在码里）。

## 线协议（JSON 文本帧）

与服务端 `src-tauri/src/share/signal.rs` 一致。

客户端 → 服务端：

```jsonc
{ "op": "join", "room": "ABC123", "role": "host|viewer", "name": "昵称", "pin": "可选" }
{ "op": "signal", "to": "peer-id 或 *", "data": "不透明的 SDP/ICE 字符串" }
{ "op": "ping" }
{ "op": "leave" }
```

服务端 → 客户端：

```jsonc
{ "op": "welcome", "self": "id", "host": "host-id", "peers": [{ "id": "…", "name": "…", "role": "host|viewer", "me": false }] }
{ "op": "roster",  "peers": [ … ] }
{ "op": "signal",  "from": "id", "data": "…" }
{ "op": "pong" }
{ "op": "error",   "code": "room/full|room/pin|room/host-exists|room/unknown", "message": "…" }
```

约束：一个房间 1 个房主 + 最多 20 个观众；单帧上限 256 KB；服务端**不解析** `data`，
所以换媒体实现（P2P/SFU）不需要动中继。

## 自测

```bash
node server/share-relay/selftest.mjs
```

覆盖：join/welcome、成员表、单播、广播、心跳、口令拒绝、房主独占、离开后成员表更新。
