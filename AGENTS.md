# AGENTS.md — RaySpeak 开发交接

本文件面向后续接手本仓库的 AI Agent。开始修改前请完整阅读，尤其是「硬约束」和「常见陷阱」。

## 项目概览

RaySpeak 是一个 Windows 桌面 TeamSpeak 3 第三方客户端：

- 前端：React 19 + TypeScript 5.6 + Vite 6，单页应用，UI 风格接近 KOOK / 语音房产品
- 桌面壳：Tauri 2（WebView2、无边框透明窗口、NSIS 打包）
- 协议层：Rust + `tsclient-rs 0.2.7`（**仓库内 vendor 了带补丁的副本**）
- 当前版本：`0.5.3`，应用标识 `gg.rayspeak.app`

已实现：真实加密握手、频道目录、**全服成员可见（`channelsubscribeall`）**、成员状态、
文字/私聊消息、头像、频道/服务器/组图标、频道文件传输、成员管理、Opus 语音收发、
`ray://` 深链邀请、自定义右键菜单、主题与设置、**加密频道加入（`cpw` 哈希）**、
成员进出提示音、房间头部在线状态与深浅色快捷键、轮廓化外观预设与高对比模式、
头像与联系人目录本地持久化、**可切换的音频配置档**、**火山 veRTC 内部采集 + 本地
RNNoise 降噪（麦克风只由 Rust 独占，降噪/门控/编码/发包统一在 Rust）**、
麦克风诊断（`--mic-diag` / `--mic-scan` / `--audio-status` / `--ans-probe`）、
**屏幕共享独立页面（自建中继或本机 WS 信令 + WebView2 原生采集 `getDisplayMedia` + WebRTC P2P）**、
**应用音频共享（WASAPI 进程回环混入语音上行，单流发送）**。

「共享」与「文件」的房间入口当前**暂时隐藏**（命令、弹窗与设置项都还在），
恢复时只需在 `App.tsx` 的 `room-actions` 里放回按钮。

## 硬约束（不得违反）

1. **服务器地址保密**：服务器地址硬编码在 `src-tauri/src/lib.rs` 的
   `SERVER_ADDR` / `SERVER_HOST` 常量中。页面、错误提示、日志、toast、
   deep link 中都不得出现真实地址、SRV 解析结果或文件传输主机。
2. **密码不落地**：服务器密码只用于本次握手；不得写入 localStorage、文件、日志或事件。
   允许空密码连接。
3. **先登录后进入**：未连接时只能看到登录门；昵称必填，密码可空。
4. **不伪造服务器能力**：协议做不到的功能不要伪装成真实数据。
   做不到时明确降级或标注为本地能力。
5. **不提交生成物与测试残留**：`node_modules/`、`dist/`、`src-tauri/target/`、
   `.shots/`、临时 CDP 脚本、测试截图、临时 `ws` 依赖都不要进 Git。
6. **协议相关改动先读 `src-tauri/vendor/tsclient-rs/`**：这是打过补丁的副本，
   升级 crate 后必须重新应用补丁，见 `docs/DEVELOPMENT.md`。

## 快速命令

```bash
npm install
npm run dev         # 浏览器演示模式（不连服务器）
npm run typecheck   # 每次改 TS 必跑
npm run volc:fetch     # 拉取并校验音频用的火山 veRTC SDK（首次构建前执行，不入库）
npm run app:dev     # Tauri 开发窗口
npm run app:build   # 生产构建 + NSIS 安装包
```

`app:dev` / `app:build` 走 `scripts/tauri-run.mjs`，会从 Visual Studio Build Tools
里找到 CMake 并设置 `CMAKE_POLICY_VERSION_MINIMUM=3.5`（libopus 的 CMakeLists 还是 3.1），
同时把 `cl.exe`（编译火山 shim）与 `rc.exe`（tauri-build 写资源）补进 `PATH`。
直接跑 `cargo check` / `cargo test` 时如果报「找不到 cmake」或 `RC.EXE`，
需要手动补齐环境变量（本机 VS 在 **F 盘**，`vswhere -latest` 解析到的是
`Visual Studio/18/BuildTools`，只在 C 盘找会落空）：

```bash
export CMAKE="F:/Program Files (x86)/Microsoft Visual Studio/18/BuildTools/Common7/IDE/CommonExtensions/Microsoft/CMake/CMake/bin/cmake.exe"
export CMAKE_POLICY_VERSION_MINIMUM=3.5
export PATH="C:/Program Files (x86)/Windows Kits/10/bin/10.0.26100.0/x64:/f/Program Files (x86)/Microsoft Visual Studio/18/BuildTools/VC/Tools/MSVC/14.50.35717/bin/HostX64/x64:$PATH"
```

（`aec-rs-sys` 已删除，**不再需要 libclang**。）

完整工具链说明与报错处置见 [docs/PACKAGING.md](docs/PACKAGING.md)。

本机 Rust 工具链位于非 C 盘，运行 Rust 命令前：

```bash
export PATH="/f/dev/cargo/bin:$PATH"
export RUSTUP_HOME="F:/dev/rustup"
export CARGO_HOME="F:/dev/cargo"
export RAYSPEAK_VOLC_APPID="<你的测试 AppId>"   # 仅本地环境变量，不入库
cd src-tauri && cargo check
```

产物：

- `src-tauri/target/release/rayspeak.exe`
- `src-tauri/target/release/bundle/nsis/RaySpeak_0.3.0_x64-setup.exe`

环境基线：Node 20+（当前 22.22.2）、npm 10+、Rust 1.99、CMake（VS BuildTools 自带）、
WebView2 Runtime、Windows 10/11。

## 目录结构

```
src/
  App.tsx              前端状态中枢：连接、快照、消息、深链、右键菜单、头像上传
  protocol.ts          Tauri invoke/event 的类型化封装（所有后端命令的入口）
  types.ts             前端领域模型
  settings.ts          Settings 类型、默认值、localStorage 读写、CSS 变量/属性应用
  useVoice.ts          麦克风采集、Opus 编解码、语音收发
  utils/live.ts        后端 DTO → 前端模型；组/频道/客户端映射
  utils/icons.ts       频道图标、组图标 data URL 注册表
  utils/tsText.tsx     TS 格式文本解析（[b]/[color]/[cspacer] 等）
  share/               屏幕共享会话（单例 share）
    index.ts           房间/成员/信令转发/共享列表
    host.ts            共享者状态机：phase、原生采集、暂停、换画面、观众连接
    viewer.ts          观看者状态机：joining/needs-play/playing/paused/ended/error
    failure.ts         失败分类：scope/reason|消息 → code + 排障清单
    quality.ts         画质预设、码率估算、网络评估
    status.ts          状态 → 灯（tone + 文案）
  components/share/    状态灯、来源选择器、舞台、工具栏、设置面板、失败帮助
  components/          UI 组件（登录、频道树、成员卡、聊天、联系人、设置、屏幕共享…）
  styles.css           全部样式（主题通过 CSS 变量与 data-* 属性切换）

src-tauri/
  src/lib.rs           Tauri 命令、Bridge、事件、快照循环、头像/图标/文件传输
  src/paths.rs         数据目录：`<安装目录>\data`（身份/install.json/WebView2），旧位置自动迁移
  src/audio/           采集服务：capture（volc/webview）、process、gate、encode、stats
  src/audio_volc.rs    veRTC DLL 定位与 libloading/shim 声明
  src/micdiag.rs       --mic-diag / --mic-scan（走 veRTC 采集）
  src/share/           屏幕共享：控制面（WS 信令）、房间成员、WASAPI 系统声音
  shim/volc_audio.cc   veRTC 内部采集的 C++ 薄封装（不带 SDK 时不编译）
  volc-sdk/            编译期头文件/导入库（npm run volc:fetch 生成，不入库）
  vendor/tsclient-rs/  带最小补丁的 tsclient-rs 0.2.7（见下）
  tauri.conf.json      深链 scheme、打包配置（**窗口已改由 Rust 建，不再有 `app.windows`**）
  Cargo.toml           `[patch.crates-io]` 指向 vendor 副本

docs/                  ARCHITECTURE / PROTOCOL / DEVELOPMENT / ROADMAP / SCREEN_SHARE
```

## 架构速览

```
React (App.tsx)
  │ invoke / listen
  ▼
src/protocol.ts
  │ Tauri commands / events
  ▼
src-tauri/src/lib.rs  (Bridge: Arc<Client>, caches, generation)
  │ non-Send futures via run_proto + spawn_blocking
  ▼
tsclient-rs (vendor)
  │ UDP + 文件传输 TCP
  ▼
TeamSpeak 服务器
```

- 连接成功后 Rust 侧启动 650ms 快照循环，目录或质量变化时 emit `ts://snapshot`。
- 文字消息、戳一戳、被踢、断开、权限变化、语音、深链使用独立的 `ts://*` 事件。
- 前端 `App.tsx` 是唯一大状态容器；子组件基本无业务状态。
- 设置保存在 localStorage，并通过 `applySettings()` 投影为 CSS 变量与 `data-*` 属性。

详细设计见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 常见陷阱（务必先看）

1. **tsclient-rs 的 future 不是 `Send`**：所有协议调用必须走 `run_proto()`，
   在 Bridge 自有的 Tokio runtime + `spawn_blocking` 中执行，不能直接丢进
   Tauri executor。
2. **文件传输主机不是域名**：服务器可能只有 SRV 记录。连接时 `HostLogger`
   从 tsclient-rs 日志捕获真实主机，`transfer_host()` 供图标、头像、文件传输使用；
   该值不得返回前端。
3. **组 ID 有两个命名空间**：服务器组 `s<rawId>`，频道组 `c<rawId>`。
   原始数字 ID 会冲突，不能混用。
4. **`channel_order` 不是排序键**：它是“前一个同级频道 ID”的 predecessor 链。
   后端快照已按服务器树顺序输出，前端不要再按 `order` 数值排序。
5. **必须订阅文本通知**：连接后发送
   `servernotifyregister event=server|channel|textchannel|textprivate|textserver`，
   否则消息能发出但收不到任何回声/他人消息。
6. **频道消息的 `target` 常为 0**：`notifytextmessage targetmode=2 target=0` 表示
   “发送者当前频道”。不要用 `targetId` 匹配频道 ID；映射时回退到 invoker 所在频道。
7. **服务器信息来自握手**：`serverinfo` 会因权限被拒；服务器名称/图标/版本/上限
   从 `initserver` 参数获取（vendor 补丁暴露）。侧栏服务器卡片使用它。
8. **头像协议**：`client_flag_avatar` 是 MD5；文件在频道 0，路径
   `/avatar_<UID 每字节拆成 a-p 两个字母>`。上传先传 `/avatar_<md5>` 再
   `clientupdate client_flag_avatar=<md5>`；删除用 `ftdeletefile cid=0 name=/avatar_`。
   测试头像请用一次性身份，**不要覆盖真实用户头像**。
9. **深链有两条路径**：Tauri 事件 `ts://deep-link` 和渲染进程内部的
   `rayspeak:deep-link` 自定义事件。未连接时先存 `deepLinkRef`，登录后处理。
   冷启动 URL 通过 `take_deep_link` 命令取一次。
10. **单实例**：`tauri-plugin-single-instance`（启用 deep-link）必须保持首个注册；
    第二个实例会把 URL 转发给已运行实例。
11. **前端会为所有新客户端预取 `clientinfo`**（简介/平台/头像 hash/频道组）。
    大服务器上这是 N 次请求，改造时考虑并发/限流。
12. **空密码必须继续可用**，密码只在内存中的 `sessionCreds` 使用。
13. **本地缓存键**：`rayspeak.avatars.v1`（头像）与 `rayspeak.contacts.v1`（联系人目录）
    存在 localStorage，只用于离线展示与头像持久化，不得据此伪造服务器在线状态；
    「设置 → 网络与高级 → 清理本地缓存」会同时清空它们。
14. **面板透明度**：所有纯色面板走 `--panel*` + `--opacity-k`（`panelOpacity / 80`），
    新增面板请使用 `var(--panel)`，不要写死 `rgba(255,255,255,…)`，否则不透明度滑杆会失效。
15. **成员可见性靠 `channelsubscribeall`，不是 `clientlist`**：语音连接（client_type=0）上
    `clientlist` 一律 `2568 insufficient client permissions`、`servernotifyregister` 一律
    `516 invalid client type`（两者都是查询会话的能力）。连接后必须发一次
    `channelsubscribeall`，服务器才会补推其他频道的 `channelclientlist` /
    `notifycliententerview`；快照循环每 ~30 秒重订阅一次做无损重同步。不要再往
    `connect_server` 里加 `servernotifyregister` / `refresh_clients`，它们是无效命令。
16. **频道密码位来自欢迎流 `channellist`**（`channel_flag_password`），`refresh_channels`
    同样会被 2568 拒绝，别再调用。加入用 `clientmove clid=<self> cid= cpw=`，
    其中 `cpw` 必须是 `base64(sha1(明文))`——语音连接的密码字段全是这个规则，发明文时
    密码正确也会回 `781 invalid channel password`（坑过一次，见 `prepare_client_password`）。
    权限不足是 `2568`，两者提示必须分开，且别把所有含 “password” 的错误都当成服务器登录密码。
17. **播放只有 WebView 一条路径**：解码、抖动缓冲、混音、音量都在前端
    （`useVoice.ts`），Rust 侧 `on_voice_data` 只负责把 `ts://voice` 转发给前端。
    早期那套「WASAPI 原生播放（`nativeAudio` / 原生输出设备）」已经删除——
    不要再加回来：它没有播放参考信号，AEC 不收敛，还额外引入设备时钟漂移。
    设置页也不再显示「播放管线」卡片，只保留扬声器音量 / 输出设备 / 测试音。
18. **音频是「Rust 采集 + 前端播放」两段式，采集只有 veRTC 一条链路**：
    麦克风由火山 veRTC 内部采集独占（`src-tauri/src/audio/capture/volc.rs`），
    前端**不做任何采集**。**门控、编码、`Client::send_voice` 都在 Rust**，
    不要在 `useVoice.ts` 里重新加 getUserMedia/编码器/VAD。
    浏览器采集（`audio_push_frame` + WebView AudioWorklet）已在 0.4 整体删除；
    不要再加回来——设备/时钟/AEC 只保留一套，语义唯一。
    - 降噪不用 veRTC 的 AINS：`setAnsMode` 在只取 `onRecordAudioFrame`（不进房）时
      不作用于回调帧（`--ans-probe` 实测 0/3/4 三档电平一致）；进房会产生 RTC 时长
      （按房间内用户计时），因此降噪由本地处理器完成，链序 高通 → 降噪 → 门控 → 编码，
      音乐模式跳过。配置字段 `denoise` 取三种值：
      `rnnoise`（`process/rnnoise.rs`，`nnnoiseless`，10 ms 前瞻、CPU 极低，默认）、
      `dfn`（`process/dfn.rs`，`deep-filter-rt` 内嵌 DeepFilterNet3 模型，30 ms 延迟、
      稳态噪声抑制更强）、`off`。
    - `AudioService` 只有一个后台线程，配置走命令通道；`send_voice` 必须在锁外调用。
    - 设备 ID 只存 `nativeInput`（veRTC ID）；Rust 找不到指定设备时直接报错，
      绝不悄悄回落系统默认，错误经 `audio_stats.error` / `audio_status.error` 上报。
    - 采集失败（SDK/DLL/AppId/设备）时没有兜底：麦克风不可用，设置页诊断卡显示原因。
    - 自听与底噪校准走 `audio_set_monitor`：采集线程把「高通 + 降噪后、门控前」的帧经
      `ts://mic-monitor` 推给设置页播放/计量，未连接也能临时开麦。
      **不要**再让设置页用 `getUserMedia` 测麦克风——那会读到另一支设备，
      与实际发送不一致（这次就是因此重做的）。
    - 只有「检测所有设备」会临时停采集（`onAudioTestHold` + 等 ~260 ms），
      因为它要逐个打开设备，会和常驻采集抢设备与「SDK 全局单例」。
    - 火山 SDK 不在仓库里：`npm run volc:fetch` 生成 `resources/volc/` 与
      `volc-sdk/`（都不入库）。运行期用 `LOAD_WITH_ALTERED_SEARCH_PATH` 从
      `resources/volc` 加载 DLL，构建期用 `/DELAYLOAD:VolcEngineRTC.dll`
      （缺 DLL 时进程仍能启动，但麦克风不可用）。`VolcEngineRTC.dll` 还静态依赖
      `openh264-4.dll`，少一个就会报 `0x8007007E`。
    - AppId 只从 `RAYSPEAK_VOLC_APPID` 或 `resources/volc/appid.txt` 读取，
      不写进代码/文档/日志；`--audio-status` 会分别报告 compiled / dllLoaded / appId。
    - `shim/volc_audio.cc` 里的中文注释必须用 `/utf-8` 编译，否则 MSVC 按 GBK
      解析会吞掉换行，报一堆莫名其妙的语法错误。
19. **音频配置档（`audioProfiles`）是音频设置的唯一持久化形态**：19 个音频字段
    会即时写回当前配置档（`App.tsx` 的 `updateSettings` + `captureAudioProfile`），
    切换配置档走 `audioProfilePatch`。新增音频设置项时必须同步加进
    `AUDIO_PROFILE_KEYS`（例如 `denoiseMix` / `dfnAttenDb`），否则它不会随配置档保存。
20. **个人简介必须用 `clientedit`**：`clientupdate` 只接受昵称/静音/头像等字段，
    传 `client_description` 不会报错但也完全不生效。正确写法是
    `clientedit clid=<self> client_description=...`（权限
    `b_client_modify_own_description`）。连接后先 `getClientDetails(self.clid)`
    把服务器简介回填到设置，再以它为基线做 900ms 防抖推送；
    不要在 `clients` 快照里做防抖（每 650ms 会重置计时器）。

21. **屏幕共享的控制面复用 TeamSpeak 连接**：`share/link.rs` 把一条 JSON 信令按
    512 字节切片、base64url 编码后塞进文本消息，接收侧用同一前缀 `RSSIG1|` 重组。
    `attach_handlers` 里的 `on_text_message` 命中标记就交给控制面并**直接 return**，
    不发给前端聊天层；新增共享功能也必须在 `RSSIG1|` 命名空间内，否则会污染聊天记录。
    不要把 SDP 直接当一条消息发——服务器文本上限各站不同，超过就被截断。
22. **控制面有两种提供方，房间身份必须跟着切**：`provider=server` 走 TeamSpeak，
    `provider=relay` 走自建 WebSocket 中继（`src/share/relay.ts` + `server/share-relay/`）。
    切换提供方要结束正在进行的共享与观看（房间变了，旧会话没有意义），
    见 `share/index.ts` 的 `setProvider`。中继只转发 `payload` 字符串，不解析 SDP。
23. **媒体面仍然是 WebRTC P2P，没有 TUN、没有提权**：旧实现里的 EasyTier 组网、
    本地 STUN、信令 mesh、`--share-helper` 提权入口**已经全部删除**，不要再加回来。
    直连靠 STUN，打洞失败用可选的 TURN 兜底（`src/share/config.ts` 的 `ice`），
    判断链路类型用 `encode.ts` 的 `pathOf`（candidate 是 relay 就算中继）。
    2026-12-22 起**默认内置一个第三方公共 TURN**（`DEFAULT_TURN_URL/USER/PASS`，公开凭据），
    能直连仍优先直连。共享配置升到 `rayspeak.share.v5`：v4 空 TURN 迁移时自动补内置节点；
    v5 中清空 TURN 是「用户主动只打洞」，`normalizeConfig` 不可强行填回。公共节点无 SLA，
    可能失败或限速；设置里可替换为自建 TURN，生产长期方案仍建议受控节点。
24. **会话状态只有一个所有者**：Rust 只维护「控制面成员 + 采集会话」，谁在共享、
    谁在看、暂停与否全在前端 `host.ts` / `viewer.ts`。不要在 Rust 里再存一份共享
    状态，否则断线重连时两份状态一定对不上（旧的 EasyTier mesh 就是这么坏的）。
25. **画面采集走 WebView2 原生 `getDisplayMedia`**（`src/share/capture.ts`），
    不自己写 WGC/DXGI。Chromium 内核底层就是 WGC，拿到的是真正的
    `MediaStreamTrack`，编码与发送交给 WebRTC 自己。
    - 约束只能写 `ideal`：屏幕源尺寸由用户显示器决定，写 `exact` 会 OverconstrainedError；
      分辨率/帧率一律留给发送端 `scaleResolutionDownBy` / `maxFramerate`，
      所以共享中改画质不需要重新采集，也就不会弹第二次选择器。
    - `getDisplayMedia` **必须在点击手势里调用**：`host.start()` 里它是第一个 await，
      且在任何其它异步工作之前，否则浏览器判定没有用户手势直接拒绝。
    - 用户在浮条上点「停止共享」会让轨道 `ended`，必须收尾整个会话
      （`capture.ts` 的 `onCaptureEnded` → `host.stop('capture-ended')`），
      否则界面停在「正在共享」而观众看黑屏。
26. **启动要带代次守卫**：采集与编码都在前端，所以守卫在 `host.ts` 的 `generation`
    与 `viewer.ts` 的 `generation`——每次 start/stop 递增，**每个 await 之后都要重新
    确认自己仍是当前会话**。少了它，「启动中点了停止」会留下第二个 PeerConnection
    或第二条采集轨道。Rust 侧只有信令服务需要同类守卫。
27. **观众准入在本机判定**：容量（`maxViewers`，默认 20）、房间 PIN、是否仍在共享，
    都在 `host.ts` 的 `handleHello` 里检查，拒绝要回 `deny` + 稳定代码
    （`session/full` / `session/pin` / `session/gone`），前端据此显示排障清单。
    不要靠「静默不响应」来拒绝——那会让观众一直卡在 joining。
28. **房间身份与邀请码**：房间 = `sha256(服务器地址 + 频道)` 的前 6 字节，只在 Rust
    计算，可以展示但不可逆。邀请码是 `RS2.` 开头的 base64（频道 + PIN + 可选中继
    地址），**不得**包含服务器地址、房间密钥或任何凭据；PIN 是防误入的软门槛，
    不是安全边界（明文随 hello 发给共享者，真正的加密由 DTLS-SRTP 负责）。

29. **真实频道 id 是纯数字，不是 `c<id>`**：后端 `ChannelDto.id` 来自
    `channel.id.to_string()`（`c` 前缀只用于**组** id）；`join_channel` 也直接
    `parse::<u64>()`。共享页曾按 `c12` 解析，导致真实频道永远显示「不是真实语音
    频道」、按钮禁用。解析时要兼容两种写法但**去掉 `c` 前缀**，且空串必须
    判为无效（`Number('') === 0` 会误进频道 0 的房间）。
30. **不要把画面采集搬回 Rust**（2026-12-12 移除，别加回来）。两条原生路线都被
    本机环境打死，有实测证据：
    - `DXGI Desktop Duplication + NVENC + webrtc-rs`：开着带反作弊的游戏（如三角洲
      行动 / ACE）时，`DuplicateOutput` 之后第二次 `AcquireNextFrame` 直接在
      `nvwgf2umx.dll` 里 `0xc0000005` **崩掉整个进程**（事件日志三次崩溃偏移完全
      相同）。用分阶段探针隔离过：纯 DXGI「取帧 + 零拷贝 + 释放」20 次全部正常
      （几百微秒/帧），**一加 NVENC 编码就挂死**；纯 NVENC（不碰 DXGI）又完全正常。
      也就是说这条组合在这类环境下不可用，不是参数问题。
    - `WGC → CPU 读回 → JPEG → Tauri IPC → JS 解码 → 再编码`：两次有损压缩 +
      两次跨进程搬运，30fps 就是天花板。
    - 现在的原生方案实测：1920×1200、单帧编码 **6.43ms**、**0 次降分辨率**、
      观众端 **50–51fps / 0 丢包 0 掉帧**。
    - `crates/raycapture` 仍留在仓库当独立实验 crate，但**不是** `src-tauri` 的依赖，
      不参与打包；`src-tauri/Cargo.toml` 里已经没有 `raycapture` / `webrtc` / `rtc`。

31. **别再引入「帧过 IPC」的路径**（历史结论，仍然有效）：Tauri 走 WebView2 自定义
    协议，实测吞吐只有约 **106MB/s**（1MB ≈ 9µs，每趟另有约 2.6ms 固定开销；
    按 3MB 拆块后线性不变，别指望分块绕过）。1728×1080 的 RGBA 一帧 7.3MB ≈ 70ms，
    采集会被压到 9fps；即便压成 JPEG q80 也只有 ~27fps 端到端。
    新增任何把大块像素/文件交给前端的路径，先按「字节数 ÷ 100MB/s」估算，必要时先压缩。
    但**画面本身现在不走这条路**：`getDisplayMedia` 直接给 `MediaStreamTrack`，
    一帧都不跨进程。轨道必须保持 `contentHint='motion'`。

32. **系统声音必须排除自身进程树**：可选系统音频走 WASAPI 进程回环
    （`share/audio.rs`，Windows 10 2004+），
    `ProcessLoopbackMode` 固定为 `PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE`，
    `TargetProcessId` 取 `GetCurrentProcessId()`。改成整个系统回环或包含自身，
    会把 RaySpeak 收到的语音再采一遍发出去，直接形成回声。音频在开始共享时
    一次性协商（没有重协商）：启动失败只允许降级成无声画面并显示 `audioError`，
    不能让共享整体失败。`share_audio_read` 固定返回**平面 f32**（L…R 分段），
    前端 `AudioData` 用 `format:'f32-planar'`；格式不一致会把声音播成噪声。
    激活参数必须用 `CoTaskMemAlloc` 放在堆上再塞进 `PROPVARIANT` 的 VT_BLOB：
    windows-rs 的 `PROPVARIANT` 实现了 Drop（`PropVariantClear`），会对
    `pBlobData` 调 `CoTaskMemFree`；指向栈上会让进程以
    `STATUS_HEAP_CORRUPTION` 立即退出（已踩过）。`Initialize` 的 flags 必须包含
    `AUDCLNT_STREAMFLAGS_LOOPBACK`，否则返回 `AUDCLNT_E_INVALID_STREAM_FLAG`
    （0x88890021），只有 AUTOCONVERTPCM/SRC_DEFAULT_QUALITY 不够。
    WGC 对被最小化窗口不产帧：`IsIconic` 必须继续上报（前端据此显示「已最小化」
    警告），不要用「最后收到帧的时间」猜停帧原因。

33. **应用音频共享（`audio/appshare/`）是「混音」，不是第二条语音流**：一个连接只有
    一路 `send_voice`，所以应用音频在下混成单声道后，于**处理链之后、门控之前**
    混进麦克风帧（这样音乐不会被 RNNoise/DFN 和高通削掉）。不要改成「另开一个客户端
    连接发音乐」——那需要第二条身份和服务器权限。
    - 门控用 `VoiceGate::set_force(true)` 常开：音乐是连续信号，走 VAD 会一顿一顿。
    - 静音语义：`input_muted` **只静音麦克风**（混音前清零麦克风样本），应用音频由
      自己的停止按钮和音量控制；不要图省事把整条流一起停掉，否则用户没法「静音说话、
      只放音乐」。
    - 共享期间编码器切音乐参数（`encoder_config()`：codec 5、≥96 kb/s），停止后重建
      回语音参数；`Encoder::new` 必须走 `encoder_config()`，别再直接用 `self.config`。
    - 采集端必须 `PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE` + 本进程 PID
      （全系统模式）或 `INCLUDE` + 目标 PID（单应用模式）；包含自身会把队友语音
      再采一遍形成回声。
    - 停止共享**不要 join** 采集线程：它最多在一次 200 ms 事件等待后自行退出，join 会
      阻塞音频引擎线程直接造成上行断帧。`teardown()` 必须先 `stop_share()`。
    - 需要 Win10 2004（build 19041）以上；不支持时只报错，不降级成「整个系统回环」
      （那条路会把 RaySpeak 自己的输出一起采进去）。
    - 回环音频与麦克风是**两套时钟**，`read_mono` 必须走 `Drift` 实时重采样
      （插值相位 + ±0.3% 步进，死区内步进恒为 1.0）。**绝对不要**改成「丢样本」
      「补零」「硬 clamp」——这三个都会在波形上留台阶，听感就是持续的电流声，
      已经踩过两次（`deadband_is_sample_exact` / `starvation_holds_last_sample`
      两个单测守着）。
    - 混音只做线性叠加，限幅只留编码前的 `limit()`（软限幅）；人声说话时用
      `DUCK_GAIN` 侧链闪避音乐 10 dB，否则人声和音乐一起顶在限幅器上会又闷又糊。
    - 界面入口有两个：语音条中间的 `AppShareQuick`（目标列表/停止/音量）与设置页的
      `AppShareCard`（详细状态/诊断），两边共用 `hooks/useAppShare.ts`，不要各写一套
      轮询。共享音量也必须走这个 hook（`volume` 选项 → `app_share_set_volume`）：
      只在设置页下发会导致语音条浮层拖滑杆「百分比在动、声音不变」。
      房间布局切换只在房间头 / 设置页 / 快捷键里，顶部栏不放。
    - 排查卡顿先看设置页的「处理耗时 / 缓冲深度」：`tickMs` 接近 20 是 CPU（降噪/编码）
      问题，个位数则是时钟或网络；`bufferedMs` 应在 60~100 之间浮动。

34. **屏幕共享的信令走独立 WebSocket，**绝对不要**再塞进 TeamSpeak 聊天消息**：
    旧实现把 JSON 切片成 `RSSIG1|` 段塞进私聊/频道消息，服务器对每个客户端有
    「N 条 / M 秒」的泛洪保护（默认 10 条 / 3 秒），超额消息被**静默丢弃**，而
    `sendtextmessage` 不等回执——结果是握手永远停在「正在连接共享者」，本机日志还
    看不出错。现在对齐 piik 的形态：
    - 房主**自带服务端**（`src-tauri/src/share/signal.rs`）：进入共享时监听
      `signalPort`（默认 7980），房间号来自邀请码；房主自己是房间里的本地成员，
      不绕 localhost。观众直连 `ws://<房主IP>:<端口>`，或用 `provider=relay`
      指向自建中继（`server/share-relay/server.mjs`，线协议完全相同）。
    - 线协议 `{op:join|signal|roster|welcome|ping|pong|error}`，负载 `data` 是不透明
      字符串（服务端不解析 SDP）。单帧上限 256 KB，**没有切片**，一条 offer 就是一个帧。
    - 协商方向与 piik 一致：**共享者发 offer**（`addTransceiver(track)` →
      `createOffer`），观众回 answer。不要再改回「观众发 recvonly offer + 共享者
      replaceTrack 回答案」，那条路多一次方向翻转，编码参数也更容易写不进去。
    - 房间与会话都**不依赖 TeamSpeak**：未连服务器也能共享（只有公告到聊天需要连接）。
    排查打不通时按顺序看「房间卡片的地址/房间号 → 成员表 → 日志里的
    `已请求加入 / 已向 X 发出 offer / 收到 offer` 这几行」，先确认两侧在同一个房间。

35. **「房间就绪」只看信令阶段，不要掺角色进度**：房主开好房间后 `phase` 是
    `listening`（不是 `ready`），此时 `host.phase` 仍是 `idle`。曾经写成
    `ready = phase === 'ready' || (phase === 'listening' && host.phase !== 'idle')`，
    结果房主永远拿不到 ready：采集来源不刷新、「选择画面并开始」被禁用、
    用户看到的全是「还不能开始共享」——整个功能等于不可用。
    正确判断是 `phase === 'ready' || phase === 'listening'`。
    同理 `openRoom` 的复用条件也必须包含 `listening`，否则每次「开始共享」都会
    重新 bind 端口，第二次必然 `EADDRINUSE`（`stop_inner` 之后 listener 还在
    `accept()` 上挂着，端口没释放）。现在 `accept_loop` 用 `select!` 同时等
    `stop` 与 `accept`，收到停止信号立刻 return 并 drop listener。

36. **`RTCRtpSender.setParameters()` 必须在 `setLocalDescription()` 之后调用**：
    协商前 sender 还没 negotiated，调用会抛 `InvalidStateError`。旧代码把它放在
    `createOffer()` 之前，并且 `catch {}` 把异常吞了——于是 `maxBitrate` **从未生效**，
    编码器一直用 SDP 默认的 ~2.5Mbps，1080p 的桌面内容撑不住，WebRTC 直接把编码
    分辨率砍到 **768×480**。用户看到的「又糊又卡 + 网络带宽不足」根因就在这里，
    而日志里**什么都看不出来**。
    现在 `applySendParams()` 返回 `{ ok, maxBitrate, maxFramerate, error }`，
    调用方必须把 `ok` 打进日志；`host.ts` 里顺序是
    `addTransceiver → createOffer → setLocalDescription → applySendParams`。
    **`scaleResolutionDownBy` 是缩小倍数，必须 >= 1**；`scaleFor()` 返回的是输出/源
    比例（<= 1）。两者互为倒数，由 `quality.ts` 的 `downscaleFor()` 统一换算。把 0.6
    之类的比例直接写进去会被 Chromium 拒绝整组参数，连码率和帧率上限一起失效。
    `reapplyBitrate()`（共享中改画质）也必须把回读结果打进日志，不能只在发 offer 时记。
    2026-12-22 双实例实机验收见 `docs/SCREEN_SHARE.md` 第八节。
    排查画质问题先看诊断面板里有没有「发送参数：已生效 N Mbps」这一行。

37. **发送帧率要贴合采集的实际交付帧率，不要写死**：`maxFramerate` 写高了，
    编码器一直「欠帧」，pacer 队列积压会被 WebRTC 判成 `qualityLimitationReason
    = bandwidth`（界面显示「网络带宽不足」，与真实带宽无关）；写低了又白白丢帧。
    现在 `resolveSendFps(quality, measuredFps)` 按主循环统计的交付帧率自适应
    （留 10% 余量），`host.adaptSendFps()` 在帧率变化超过 5fps 时重新下发，
    最多调 4 次防止抖动。**换硬件编码前不要把这个上限改回固定值。**

38. **数据一律落安装目录，C 盘零写入**（2026-12-17 起，`src-tauri/src/paths.rs`）：
    身份、`install.json`、WebView2 数据（localStorage 里的设置）全在 `<安装目录>\data\`；
    安装目录不可写时才退回 `%APPDATA%\gg.rayspeak.app`。首次以新布局启动会把旧位置的
    数据搬过来并清掉旧目录（`migrate_legacy`，有单元测试）。
    - **窗口必须由代码建**（`lib.rs` 的 `setup` 里 `WebviewWindowBuilder::data_directory`）：
      `tauri.conf.json` 的 `dataDirectory` 只能是「相对 localDataDir」的路径，挪不回安装目录。
      **不要再把 `app.windows` 写回 `tauri.conf.json`**，否则会和代码建的 `main` 冲突且落回 C 盘。
    - **测试隔离靠复制 exe**：数据跟着 exe 走，`$env:APPDATA` 已经不管身份了；把
      `rayspeak.exe` 复制到空目录运行就是独立 profile（见 `docs/DEVELOPMENT.md`）。
    - 新增任何持久化文件走 `paths::data_root()` / `paths::webview_dir()`，别再直接用
      `app_config_dir()` / `app_local_data_dir()`。

## 当前状态与已知缺口

已实测：空密码登录、频道顺序、消息收发（频道/私聊）、左右气泡、ray 深链（含 OS 唤起）、
头像下载与上传/删除、服务器卡片、组图标、右键菜单、exe 图标。

屏幕共享已实现：独立页面、本机信令服务端与公网 / 自建 WebSocket 中继、原生
WebView2 getDisplayMedia（WGC 内核）采集、WebRTC P2P（STUN/TURN）、
同频道自动发现、观众准入上限与房间 PIN、画质档位与热更新、全屏观看、
**可选系统声音（进程回环，排除 RaySpeak 自身）**。
2026-12-22 已用同机两个隔离的桌面实例经公网中继完成视频 / 系统声音 / 画质热更新 /
剪贴板邀请 / 暂停 / 停止 / 离开的实机验收（见 `docs/SCREEN_SHARE.md` 第八节）。
同日用 GitHub Actions 公网 runner 作为远端主机、最终发布版 `rayspeak.exe` 作为观众做了
跨网络实测（第九节）：默认无 TURN 时，信令能通但对称 NAT 下 ICE 失败；两端配置临时
TURN 后，VP8 1280×720 经 TURN/UDP 实际到达发布版并播放，界面显示「中继、320ms」。
随后按用户要求把该公共 TURN 内置为默认值，并用全新 profile 的新发布版重跑云端主机 →
本机发布版：一次 ICE 失败后不修改配置重试成功，VP8 1280×720 约 29fps、实测直连
174ms/0% 丢包，host/srflx/relay 候选均生成；TURN 实际转发路径由前次同节点测试证明。
**默认安装包现在开箱带公共 TURN，但该节点无 SLA；首次重试前也出现过一次失败，不能把
它说成所有异地网络都保证可用。**
**尚未完成两台远端 RaySpeak 桌面双端的完整组合 + 真实 TeamSpeak 登录人工验收。**
**正式安装包优先用 `npm run installer:build` 的自研美化安装器**（`dist-installer/RaySpeak-Setup-<版本>.exe`），
`npm run app:build` 的 NSIS 只是中间产物；升级时自研安装器会读取旧 `<安装目录>\data\install.json`
的 `server` 并预填，避免覆盖用户的私有服务器地址。2026-12-22 真实登录排查结论：内置默认域名
没有 A 记录，但有 `_ts3._udp` SRV 记录指向实际语音节点和非默认端口（vendor 的 `discovery.rs`
本来就负责 SRV 解析）。曾误加只查 A/AAAA 的 `tokio::net::lookup_host` 预检导致「无法解析」，
**该预检已删除，不要再加回**；同时 vendor resolver 已改为优先读系统 DNS 设置，读取失败才退回 Google。
真实服务器目前要求服务器密码，空密码会被拒（`invalid server password`, 1028）；真实登录验收必须
输入正确密码，不能再用演示模式冒充。2026-12-22 傍晚已用用户提供的密码在最终发布版真实登录成功
（约 0.6 秒进入服务器频道列表，延迟约 32ms）；测试后确认密码不在 localStorage、sessionStorage
或页面文本中。vendor `handshake/mod.rs` 的 `client_version` / `client_version_sign` 必须是真实
签名值（现使用 `3.6.2 [Build: 1695203293]` 及对应签名），不能再写 `3.?.?` 占位串。

已知限制/可继续做的工作见 [docs/ROADMAP.md](docs/ROADMAP.md)。
其中重要的有：离线联系人头像不持久化、历史消息头像不会动态补全、
无消息历史（TS 协议限制）、无好友系统、大服务器 `clientinfo` 预取需要限流、
vendor 补丁需要随 crate 升级维护、屏幕共享无中继树。

## 提交前检查

```bash
npm run typecheck
npm run volc:fetch       # 首次构建/打包前（veRTC 采集 SDK）
cd src-tauri && cargo test --lib && cargo check
npm run app:build
```

- 搜索并确认界面/错误/日志中没有真实服务器地址或解析后主机
- 确认没有新增临时脚本、截图、`ws` 依赖
- 涉及协议行为时更新 `docs/PROTOCOL.md`；改共享信令时同时更新 `docs/SCREEN_SHARE.md`
- 涉及架构/状态流时更新 `docs/ARCHITECTURE.md`
- 改 UI 后至少在 `npm run dev` 演示模式检查，并在可能时用真实窗口验证

## 文档索引

- [README.md](README.md) — 用户视角功能与运行说明
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 模块、状态、数据流
- [docs/PROTOCOL.md](docs/PROTOCOL.md) — TeamSpeak 命令/事件与补丁说明
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) — 构建、调试、打包、维护流程
- [docs/PACKAGING.md](docs/PACKAGING.md) — 打包步骤、工具链依赖与常见报错
- [docs/SCREEN_SHARE.md](docs/SCREEN_SHARE.md) — 屏幕共享：控制面、媒体面、采集与限制
- [docs/SHARE_RELAY.md](docs/SHARE_RELAY.md) — 自建中继：线上协议与部署
- [docs/APP_AUDIO_SHARE.md](docs/APP_AUDIO_SHARE.md) — 应用音频共享：进程回环、混音、编码与验证
- [docs/ROADMAP.md](docs/ROADMAP.md) — 已知缺口与建议任务
- [docs/CHANGELOG.md](docs/CHANGELOG.md) — 变更记录（按批次：功能、协议修复、验证记录）
