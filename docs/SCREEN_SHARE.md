# 屏幕共享（房主自带信令 + WebRTC 媒体面）

屏幕共享按 [piik](https://github.com/TNTcraftHIM/Piik) 的形态重建：**控制面与媒体面分离**，
房主自带信令服务端，观众用邀请码直连，画面走 WebRTC 点对点。

## 一、拓扑

```
房主 RaySpeak                          观众 RaySpeak
┌───────────────────────────┐          ┌───────────────────────────┐
│ getDisplayMedia → 轨道     │          │ 收到 offer → 回 answer     │
│      │                    │          │      │                    │
│      ▼                    │          │      ▼                    │
│ RTCPeerConnection ────────┼── P2P ───┼── RTCPeerConnection        │
│      │                    │  (DTLS)  │                            │
│      ▼                    │          │                            │
│ 信令服务端 :7980 ◄────────┼── WS ────┼─ 信令客户端                 │
│ （进程内，房间=邀请码）     │          │                            │
└───────────────────────────┘          └───────────────────────────┘
```

- **控制面**：`src-tauri/src/share/signal.rs` 支持三种部署：房主本机起一个
  WebSocket 服务端（默认端口 7980）、连公网中继，或连自建中继；当前默认配置走
  公网中继。交换的只有 SDP/ICE 字符串，服务端**不解析**。
- **媒体面**：`src/share/host.ts` / `viewer.ts` 的 `RTCPeerConnection`，H.264 硬编优先，
  直连靠 STUN，打洞失败默认由内置公共 TURN 兜底（可换自建节点或清空）。画面不经过信令服务端。
- **共享信令不依赖 TeamSpeak**：房间与媒体走独立 WebSocket + WebRTC；只有「往频道
  发公告」需要连接。桌面壳仍保留「先连接再进入」的登录门。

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
- 跨网络：默认信令走内置公网中继；也可切成自建中继（见 `docs/SHARE_RELAY.md`）。
  **注意中继只解决信令**，媒体另外默认内置一个公共 TURN 兜底；完整部署与替换步骤见
  `docs/SHARE_REMOTE.md`。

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

状态归属没有变化：会话仍由 `src/share/index.ts` 与 `host.ts` / `viewer.ts` 持有，
页面只做交互编排；`getDisplayMedia` 仍在开始共享的点击手势内触发。诊断面板仍懒加载，
离开页面且没有共享 / 观看时仍释放控制面。

首轮重构后的实机验收又修了几处原有代码的问题（详见第八节）：

- `RTCRtpSender.scaleResolutionDownBy` 原来误传了 `scaleFor()` 的输出比例（如 0.6），
  而 Chromium 要求缩小倍数（>= 1）。这会让整组 `setParameters()` 被拒绝，界面选中的
  分辨率和码率实际上没有下发。现在由 `quality.ts` 的 `downscaleFor()` 取倒数，
  `readSendParams()` 再换算回比例用于日志；开始共享与共享中改画质都打日志。
- 本地暂停只把 `viewer.localPaused` 置位并不改 `stage`，舞台覆盖层与状态徽标原来只看
  `stage === 'paused'`，导致本机暂停后没有提示。现在以 `localPaused` 优先驱动覆盖层、
  信息带与控制台副标题；宿主暂停仍由 `stage === 'paused'` 表达。
- 无声音共享时信息带错误写「声音 开启」，静音按钮也可点。现在按会话的
  `hasAudio` / 实际音轨显示「无共享声音」并禁用本机静音按钮。
- 远端信令任务在 `stop_inner()` 取走 outbound 后不一定会马上退出；空闲的 WebSocket
  会继续被中继当成在房内，马上重开同一房间会报 `server/host-exists`。现在
  `run_remote()` 的 outbound 分支收到 `None` 后立即回 Close 并退出，同时补了
  收到不匹配代次时关闭连接的处理。
- `.app` 使用 `overflow: hidden` 时仍可被焦点/scrollIntoView 程序化滚动；
  背景装饰使 `scrollWidth` 多出 180px，展开画质折叠区后整页可能横向错位。
  改为 `overflow: clip`（不是滚动容器）后截屏与交互都保持稳定。
- `scripts/tauri-run.mjs` 在 Windows 上混用 `PATH` / `Path` 导致 cargo 拿到旧 PATH；
  现在改写已有的大小写不敏感键。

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

## 八、双实例实机验收（2026-12-22）

**环境**：同一台 Windows 桌面，两个隔离 profile 的真实 Tauri 2 / WebView2 159 应用实例
（`rayspeak.exe` + `volc/` 资源，debug 构建加载 Vite 源码，便于远程调试驱动）；经公网
WebSocket 中继；真实 `getDisplayMedia` 采集整屏（1920×1200@60Hz）。

**驱动方式与边界**：观众侧用真实按钮完成「从剪贴板粘贴邀请码 → 进入房间 → 观看」，
并用界面按钮完成暂停、继续、静音、停止观看、停止共享与离开。共享端页面运行在演示
模式，`canStart` 会禁用开播按钮，所以自动化在页面内临时加了一个测试按钮，用可信点击
调用同一个 `share.startShare()`；其余状态、控制台、预览、剪贴板、播放器都是真实应用。
没有绕过登录门，也没有对真实 TeamSpeak 服务器或两台物理机做验收。

**通过项（WebRTC 媒体）**

- 720p30 / 4Mbps 档：发送参数回读 `maxBitrate=4,000,000`、`maxFramerate=30`、
  `scaleResolutionDownBy=1.667`，日志「已生效 4Mbps · 30fps · 缩放 0.60」；编码器
  H.264 / D3D12 硬编，实测输出 **1152×720、28–31 fps、0 次降分辨率**，观众
  `readyState=4`、video 1152×720、`currentTime` 持续增长；路径直连、RTT 1–2ms、丢包 0%。
- 共享中从 UI 选「高清」：`maxBitrate=26,873,856`、`maxFramerate=54`、
  `scaleResolutionDownBy=1.111`，日志「共享中画质：已生效 27Mbps · 54fps · 缩放 0.90 ·
  maintain-resolution」；两端实时变成 **1728×1080**，0 次降分辨率，无参数拒绝。
- 宿主暂停 → 观众「共享者暂停了画面」；继续 → 恢复播放。观众本地暂停只暂停本机轨，
  覆盖层显示「你暂停了本机观看」，宿主仍 live；继续后恢复。11/11 控制项通过。
- 停止观看后观众回大厅、宿主观众数清零；停止共享后宿主留在房间并显示「本次共享已结束」、
  观众列表清空；双方离开后回到干净待机。用相同房间号立即再次开房成功，验证了中继清理。
- 真实剪贴板往返：宿主点「复制邀请码」后系统剪贴板为完整 `RS3.` 码；观众在聊天文本
  前缀下点「从剪贴板粘贴邀请码」成功解析并进入房间。

**通过项（系统声音）**

- 共享打开「共享系统声音」：宿主 WASAPI 进程回环启动，`audioError=null`、`hasAudio=true`；
  观众收到 live `remote audio` 轨，信息带「含声音 / 声音 开启 / 静音按钮可用」。
- 用外部进程播放 2.4s 的 −20dBFS 双音测试 WAV，观众端音频 RTP：样点
  +185,280、包 +192、字节 +125,642、`totalAudioEnergy` 从 28.92 增到 32.78，播放器退出码 0。
- 观众点静音：本机音频轨 `enabled=false`、按钮回读 `aria-pressed=true`、信息带
  「本机已静音」；再次点击恢复，`enabled=true`、信息带「声音 开启」。5/5 音频项通过。

**未覆盖 / 已知自动化边界**

- 采集自动选源使用 `--auto-select-desktop-capture-source="Entire screen"`；该测试 flag
  在同一个 WebView2 浏览器进程中只生效一次，重载页面也不能复位。因此自动化验证了
  停止共享 → 离开 → 同房间立即重开，但「同一进程内第二次采集」需重启宿主进程后才能
  再测；正常发布版不带该 flag，由系统原生选源器处理，每次开播都应出现选择器。
- 本节两端在同一台机器上，媒体走的是本机直连；公网中继只验证了控制面。跨网络 NAT 与
  TURN 的后续实测见第九节。未验证两台物理机上的完整 RaySpeak 双端、超过 1 位观众并发、
  TeamSpeak 真实登录。
- `npm run app:build` 生成的发布版另做构建 / 打包与演示页冒烟；真实桌面 E2E 跑在 debug
  构建上，两者共享同一套 Rust 与前端源码。

## 九、公网异地实机验收与内置公共 TURN（2026-12-22）

为回答「异地是否真的能连」，又用 **GitHub Actions 的 `ubuntu-latest` 公网 runner** 做了
真正的跨网络测试，不再局限于同一台 Windows。测试点在独立临时分支上进行，结束后远端
分支与工作流均已删除；测出可用的公共 TURN 后来经产品决定改为内置默认，见本节末尾。

**两端形态（与第八节不同，需分清）**

- **远端主机**：GitHub 托管 runner（Linux、Microsoft Edge/Chrome 159），运行一个独立的
  Chromium 测试主机。它不是 RaySpeak 桌面程序，但复用同一条公网 WebSocket 中继、同一套
  内层信令（announce / hello / welcome / offer / answer / ice），用 `canvas.captureStream`
  产生可验证的 1280×720@30 VP8 画面，经真实 `RTCPeerConnection` 发往公网。
- **本地观众**：上一节构建的**最终发布版 `rayspeak.exe`**（内嵌 `tauri.localhost` 页面），
  通过真实的「观看共享 → 输入邀请码 → 进入房间 → 观看」界面接收。不是浏览器模拟，
  也没有使用 debug 源码注入。

**第一次：旧默认配置（TURN 为空）→ 异地媒体失败**

- 公网中继连通，云端主机收到本地发布版观众的 `hello`，并完成 `announce → welcome →
  offer (3305 B) → answer (3045 B) → ICE` 全流程。
- 云端主机的候选只有 `host` 本地候选与 `srflx` 反射候选；`srflx` 在多个 UDP 映射端口上
  出现，是对称型 NAT 的特征。双方均未配置 TURN，因此没有 `relay` 候选。
- `iceConnectionState` 从 `checking` 变为 `disconnected`，`connectionState` 变为 `failed`；
  约 15 秒后测试主机关闭，本地发布版始终没有收到画面。
- **结论：默认安装包在本次云端 runner 的对称 NAT 网络下不能建立异地媒体连接。**
  信令中继可用不等于画面可连通；不能把上一节同一台机器上的 `直连` 结果当成异地可用。

**第二次：两端配置同一台 TURN（仅测试环境）→ 异地媒体连通**

- 在一台公共测试 TURN 服务器上启用 UDP 3478（测试凭据为外部公开的临时凭据，未写入
  仓库/安装包/默认配置）；本地发布版通过共享配置的 `ice.turn / turnUser / turnPass`
  指向它，云端 Chromium 测试主机在 `iceServers` 中加入同一台 TURN。
- 云端主机的候选变为 `host / srflx / relay` 三类；本地观众也产生 relay 候选。
  `answer` 应用后约 0.44 秒 `iceConnectionState=connected`，随后
  `connectionState=connected`。
- 云端 `getStats()` 抽样：编码 **VP8、1280×720**，`framesEncoded=470`、约 20fps（runner
  软件编码），`bytesSent=3,424,681`、`packetsSent=3,450`、抽样瞬时约 `884 kbps`；
  `qualityLimitationReason=none`。选中候选对 `state=succeeded, nominated=true`，
  主机侧 local candidate 为 **relay/UDP**，RTT 约 **319ms**，可用出向估计约 **1.28Mbps**。
- 本地发布版真实页面：video `readyState=4`、`1280×720`，0.5 秒内 `currentTime` 从
  `0.202s` 增到 `0.713s`，无卡死；界面显示 **链路：中继、往返延迟 320ms、丢包 0%**，
  右侧显示云端主机「GitHub 云端主机」及「GitHub Actions 云端测试画面」。画面内容为
  云端测试图（`RAYSPEAK × GITHUB ACTIONS`、递增帧号、UTC 时间），并非静态占位。
- **结论：跨公网 NAT 的媒体链路在配置 TURN 后确实可用；云端 → 本机发布版观众接收成功。**

**第三次：内置公共 TURN 成为默认值 → 用全新 profile 的最终发布版重测**

- 配置改动：`config.ts` 升到 `rayspeak.share.v5`，`DEFAULT_TURN_URL / DEFAULT_TURN_USER /
  DEFAULT_TURN_PASS` 指向上述实测可用的公共 TURN（公开凭据）；旧 v4 / v3 配置迁移时若
  TURN 为空则补入默认值，v5 中用户主动清空则保持只打洞。上述三项由 5 项浏览器断言覆盖。
- 2026-12-22 15:43 重新执行 `npm run app:build`；把新 `rayspeak.exe` 放到**全新空目录**
  启动（没有预先写入任何分享配置），通过真实界面加入 GitHub Actions 云端主机的新房间
  `RMTBUILTIN8`。云端 Chromium 主机脚本同样只使用内置公共 TURN 默认值，没有额外注入。
- 打开本地发布版的连接设置，UI 实际显示 TURN 地址 `turn:146.190.244.213:3478?transport=udp`、
  用户名 `quickblox`（不显示密码）；说明新包确实带上了默认节点。
- **公共节点有波动**：首次用全新发布版默认配置尝试时，ICE 仍从 `checking` 走到 `failed`
  （云端已产生 relay 候选，但 15 秒内没完成选中）；不修改任何配置、重新启动一轮云端主机
  与观众流程后成功。因此内置节点是「有兜底」，不是可用性 SLA。
- 重试成功时的证据：
  - 云端主机候选 **host / srflx / relay** 三类；本地发布版观众也实际产生
    **host / srflx / relay** 候选（viewer relay 在连接建立后到达）。
  - 这次选中的是 **srflx ↔ srflx 直连**（主机侧 localCandidate=public srflx、remoteCandidate=
    public srflx，`state=succeeded, nominated=true`），RTT 约 **176ms**；说明有可用直连时
    不会强行绕 TURN，但内置 TURN 的 relay 候选已经就绪。TURN 真正参与转发的路径由第二次
    测试（同一公共节点、localCandidate=relay/UDP）证明。
  - 云端 `getStats()`：**VP8 1280×720**，`framesEncoded=548`、约 **29fps**，
    `bytesSent=2,809,337`、`packetsSent=3,145`、抽样瞬时约 **1254kbps**，
    `qualityLimitationReason=none`。
  - 本地发布版真实页面：video `readyState=4`、`1280×720`，0.5 秒内 `currentTime` 从
    `0.318s` 增到 `0.831s`；界面显示 **链路：直连、延迟 174ms、丢包 0%**，画面为云端
    `RAYSPEAK × GITHUB ACTIONS` 测试图。页面无 JS 异常。

**对产品交付的含义**

- 内置公共 TURN 后，新版默认安装包无需用户填 TURN 就会收集 STUN 与 TURN 候选：能直连时
  仍直连（第三次），直连失败时可由 TURN 转发（第二次，同一节点）。
- 该节点是第三方公共服务，可能限速、拒绝、临时不可用；不能承诺 SLA，上述重试前的一次
  失败就是实际例子。若用于正式生产，建议换成自建 coturn：在「连接与高级设置 → ICE」
  或设置页填写自己的 TURN 即可；清空则只打洞。
- 这次验证的一端是最终发布版 RaySpeak 观众，另一端是云端 Chromium 测试主机（不是云端
  Windows RaySpeak 房主）；尚未验证两台远端 RaySpeak 桌面程序同时作为房主/观众的完整组合。
