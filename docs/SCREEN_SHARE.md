# 屏幕共享（房主自带信令 + WebRTC 媒体面）

屏幕共享按 [piik](https://github.com/TNTcraftHIM/Piik) 的形态重建：**控制面与媒体面分离**，
房主自带信令服务端，观众用邀请码直连，画面走 WebRTC 点对点。

## 一、拓扑

```
房主 RaySpeak                          观众 RaySpeak
┌───────────────────────────┐          ┌───────────────────────────┐
│ WGC 采集 → JPEG → 轨道     │          │ 收到 offer → 回 answer     │
│      │                    │          │      │                    │
│      ▼                    │          │      ▼                    │
│ RTCPeerConnection ────────┼── P2P ───┼── RTCPeerConnection        │
│      │                    │  (DTLS)  │                            │
│      ▼                    │          │                            │
│ 信令服务端 :7980 ◄────────┼── WS ────┼─ 信令客户端                 │
│ （进程内，房间=邀请码）     │          │                            │
└───────────────────────────┘          └───────────────────────────┘
```

- **控制面**：`src-tauri/src/share/signal.rs` 在房主本机起一个 WebSocket 服务端，
  房间号来自邀请码。交换的只有 SDP/ICE 字符串，服务端**不解析**。
- **媒体面**：`src/share/host.ts` / `viewer.ts` 的 `RTCPeerConnection`，H.264 硬编优先，
  直连靠 STUN，打洞失败用可选的 TURN 兜底。画面不经过信令服务端。
- **不依赖 TeamSpeak**：房间是本机的，未登录服务器也能共享；只有「往频道发公告」
  需要连接。

## 二、为什么不用 TeamSpeak 聊天通道

早期实现把 JSON 信令切片成 `RSSIG1|` 段塞进私聊/频道消息。这条路的致命问题是
**服务器泛洪保护**：每个客户端「N 条 / M 秒」（默认 10 条 / 3 秒），超额消息被静默丢弃，
而 `sendtextmessage` 不等回执——一条几 KB 的 SDP 要切成十几片，任意一片丢了整条永远
拼不齐，界面就永远停在「正在连接共享者」。WebSocket 一条 offer 就是一个帧。

## 三、握手顺序（与 piik 同方向）

```
观众 → 房主   hello   （请求加入，带房间 PIN）
房主 → 观众   welcome （准入通过：容量 ≤ 20、PIN、会话仍在）
房主 → 观众   offer   （addTransceiver(videoTrack, sendonly) → createOffer）
观众 → 房主   answer
双向          ice     （trickle；房主 r=host，观众 r=viewer）
```

共享者才是持轨道的一方，所以由它发 offer。`announce` 仍由共享者广播，后进房间的人
用 `probe` 触发重播。

## 四、房间与邀请码

- 房间号：6 位短码，随机生成（`randomRoom()`），也可在设置里固定。
- 地址：房主局域网 IPv4 + `signalPort`（默认 7980），由 Rust 的 `lan_ip()` 给出。
- 邀请码 `RS3.`：`{ url, room, pin, hostName }` 的 base64url，**不含**服务器地址与密钥。
- 跨网络：把「信令方式」切到自建中继（见 `docs/SHARE_RELAY.md`），邀请码里的地址
  换成中继地址，其余流程完全一样。**注意中继只解决信令**，媒体还要配 TURN 兜底，
  完整部署步骤见 `docs/SHARE_REMOTE.md`。

## 五、界面与操作流程

页面按「我要做什么」分两个模式，不再把房主与观众的控件混在一页：

- **我要共享**：画质（预设 + 细调、显示器、系统声音）→ 点「开始共享」。
  一次点击完成 开房间 + 采集 + 编码 + 生成邀请码（自动复制，可选往频道发一条消息）。
  共享中左侧显示邀请码、观众列表与房间信息，工具栏只有 暂停 / 全屏 / 停止。
- **我要观看**：粘贴邀请码（或点聊天里的邀请卡片）→ 加入房间 → 列表里点「观看」。
  停止观看会直接回到列表（`viewer.reset()`），不会卡在「共享已结束」覆盖层。
- **高级设置**（右上角抽屉）：信令方式、中继地址、PIN、STUN/TURN、频道通告、连接诊断。
  共享/观看中禁止切换信令方式——那会掐断正在进行的会话。

按需启动：进共享页才初始化控制面；只有「我要共享」才枚举显示器；离开页面且没有
共享/观看时连房间一起关掉（`share.releaseIfIdle()`），状态轮询只在房间开着时运行；
抽屉与诊断面板按需渲染，诊断面板是懒加载的独立 chunk。

## 六、故障排查

| 现象 | 先看什么 |
| --- | --- |
| 开始共享报端口占用 | 设置里换 `signalPort`；`netstat -ano \| findstr 7980` 找占用者 |
| 观众连不上 | 邀请码里的地址是否是房主**局域网**可达 IP；防火墙是否放行 7980/TCP |
| 连上但没画面 | 日志里 `已向 X 发出 offer` / `收到 offer` 是否成对；ICE 是否失败（STUN/TURN） |
| 房间成员为 0 | 观众没真正 join（`phase` 不是 ready），不是界面 bug |

诊断面板读的是 `share_logs`（Rust 侧单一缓冲，服务器地址已脱敏）。

## 七、相关文件

- `src-tauri/src/share/signal.rs` — 信令服务端 + 观众客户端
- `src/share/signaling.ts` — 前端门面（开房/进房/收发）
- `src/share/index.ts` — 控制器（房间、会话列表、信令分发）
- `src/share/host.ts` / `viewer.ts` — 两侧状态机
- `server/share-relay/server.mjs` — 自建中继参考实现（同协议）
