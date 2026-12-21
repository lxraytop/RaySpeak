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

## 五、界面与操作流程（共享放映厅 2.0）

页面在分支 `feat/share-canvas-redesign` 整体重做：一块舞台占据主视觉，右侧是随角色
改变任务的控制台，下方一条信息带只回答「现在播得怎么样 / 下一步是什么」。旧版
`HostPanel` / `ViewerPanel` / `ShareStage` / `ShareControls` / `ShareSettings` 已删除，
新样式全部隔离在 `src/styles/share.css` 的 `sr-*` 命名空间，不依赖旧 `share-*` 页面样式。

- **顶栏**：产品身份、角色切换（共享屏幕 / 观看共享）、信令方式与连接状态。
  会话进行中角色切换会给出原因，不会把两种角色的控件混在一起。
- **舞台**：待机时按角色显示不同的场景与下一步入口；共享中显示本地预览，观看中显示
  远端画面。发布工具条（换画面 / 暂停共享 / 全屏 / 停止共享）与观看工具条
  （静音 / 暂停观看 / 全屏 / 停止观看）分开命名、分开归属；暂停、结束、等待点击播放、
  重连和失败都有与状态机一致的覆盖层。
- **信息带**：共享中显示真实采集尺寸、编码分辨率 / 帧率、实测码率与观众数；观看中显示
  画面规格、声音状态、直连 / 中继、延迟；待机时是三步操作提示与实际配置摘要。
- **共享控制台**：待机时只保留「四个预设 + 细调（折叠）+ 声音开关 → 选择画面并开始」；
  四个预设为原画 / 高清 / 均衡 / 轻量，默认的 1080p30 现在对应「均衡」。开播后控制台
  立即换成房间号与邀请入口、可复制的完整邀请码、真实观众列表（接通中 / 直连 / 中继、
  延迟、码率），画质与声音收进折叠区；停止共享后房间仍保留，可再次开播或离开。
- **观看控制台**：粘贴框支持整段聊天文本与「从剪贴板粘贴」，自动识别其中的 RS3
  邀请码；加入后的大厅列出每一路共享的真实分辨率 / 帧率 / 声音与观看人数，并显示
  房间成员；空房间有等待提示与刷新入口，消息尽量区分「正在等」与「已就绪」。
- **连接与高级设置**（右上角抽屉）：信令方式、中继地址、PIN、STUN/TURN、频道通告、
  连接诊断；共享 / 观看中禁止切换信令方式，抽屉从标题栏下方展开，不遮挡窗口控制。
- **失败帮助**：保留稳定错误代码与排障清单，仅在需要用户动手时弹出，不把原始异常
  或地址直接抛到界面上。

状态与能力边界没有变化：会话仍由 `src/share/index.ts` 与 `host.ts` / `viewer.ts` 持有，
页面只做交互编排；`getDisplayMedia` 仍在开始共享的点击手势内触发。信令与媒体代码
本次未改动。诊断面板仍懒加载，离开页面且没有共享 / 观看时仍释放控制面。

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
- `src/components/ScreenSharePage.tsx` — 页面编排（状态订阅、动作、全屏、失败帮助）
- `src/components/share/StudioHeader.tsx` — 顶栏与角色切换
- `src/components/share/StudioCanvas.tsx` — 舞台、待机场景、覆盖层、发布 / 观看工具条
- `src/components/share/StudioNowbar.tsx` — 实测指标与三步提示信息带
- `src/components/share/HostConsole.tsx` / `ViewerConsole.tsx` — 两侧控制台
- `src/components/share/QualityPicker.tsx` — 画质预设、细调与声音开关
- `src/components/share/ShareAdvancedDrawer.tsx` / `ShareDiagnostics.tsx` / `FailureDialog.tsx` — 设置、诊断与排障
- `src/styles/share.css` — `sr-*` 命名空间的页面样式与响应式布局
- `src/share/signaling.ts` — 前端门面（开房/进房/收发）
- `src/share/index.ts` — 控制器（房间、会话列表、信令分发）
- `src/share/host.ts` / `viewer.ts` — 两侧状态机
- `server/share-relay/server.mjs` — 自建中继参考实现（同协议）
