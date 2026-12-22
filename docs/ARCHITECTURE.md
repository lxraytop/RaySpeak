# 架构设计

## 1. 分层

| 层 | 位置 | 职责 |
| --- | --- | --- |
| 视图 | `src/components/` | 纯展示 + 局部交互状态（展开、输入、弹窗内容） |
| 应用状态 | `src/App.tsx` | 连接、快照、频道/成员/消息、深链、头像、右键菜单、弹窗编排 |
| 协议封装 | `src/protocol.ts` | 所有 `invoke` 与 `listen` 的类型化出口 |
| 领域映射 | `src/utils/live.ts` | Rust DTO → 前端模型、组注册、排序保持 |
| 设置 | `src/settings.ts` | localStorage、默认值、CSS 变量与 `data-*` 投影 |
| 本地持久化 | `src/utils/localStore.ts` | 头像缓存、联系人目录、离线判定所需数据 |
| Tauri 桥 | `src-tauri/src/lib.rs` | 命令、事件、Bridge、快照循环、文件传输 |
| 协议内核 | `src-tauri/vendor/tsclient-rs/` | TS3 握手、目录、消息、语音、文件传输（含补丁） |

前端不直接持有 `Client`；所有协议动作都是 Tauri command。

## 2. Rust 侧

### Bridge

`Bridge` 是全局 `Arc`，由 Tauri `manage`：

- `client: Mutex<Option<Arc<Client>>>`：当前连接
- `generation`：每次连接/断开递增，旧快照循环据此退出
- `self_clid`、`groups`、`channel_quality`
- `icon_cache`、`avatar_cache`：data URL 缓存，重连时清空
- `last_snapshot`：JSON 字符串，用于抑制重复 `ts://snapshot`
- `permissions`：当前身份权限缓存
- `resolved_host`：SRV 解析出的文件传输主机（仅内部）
- `pending_deep_link`：冷启动深链，等待前端取走
- `audio: Mutex<Option<Arc<AudioService>>>`：采集/处理/编码/发包服务（见「语音」）

### 非 Send future

`tsclient-rs` 的 future 不是 `Send`。`run_proto()` 把它放进
`tauri::async_runtime::spawn_blocking`，在该线程上 `block_on` Bridge 自有的
Tokio runtime。**新增任何协议命令都必须沿用此模式。**

### 连接流程

`connect_server`：

1. 校验昵称；清理旧连接、缓存
2. `load_identity()`（首次生成并写入 app config 目录）
3. `Client::new(..., ClientOptions { server_password: 空则 None })`
4. `attach_handlers()` 注册消息/戳/踢/断开/语音/插件/权限事件
5. 握手 + 等待 connected + 等待 directory ready
6. 发送五类 `servernotifyregister`
7. 拉取组列表与频道 codec quality
8. `build_snapshot()` 并写入 `last_snapshot`
9. 启动 `spawn_snapshot_loop()`，emit `ts://connected`

### 快照循环

每 650ms：

- 检查 generation、连接状态、目录是否 ready
- 每 ~46 个 tick（约 30 秒）重发一次 `channelsubscribeall`，让服务器把全部频道的
  成员重推一遍，弥补丢失的 join/leave 通知（`clientlist` 在语音连接上不可用）
- `directory_snapshot()` → `build_snapshot()`
- 与 `last_snapshot` 比较，变化才 emit `ts://snapshot`
- 连接断开时 emit `ts://disconnected` 并清理 client

目录顺序由 tsclient-rs 的 `ordered_channels_from_index()` 按兄弟 predecessor 链输出，
Rust/前端都**不得**再按 `ChannelDto.order` 数值排序。

### 命令分类

- 连接/身份：`connect_server`、`disconnect_server`、`get_identity_string`、`export_identity`
- 目录：`get_snapshot`、`refresh_directory`
- 消息：`send_channel_message`、`send_private_message`、`send_server_message`、`poke_client`
- 管理：`move_client`、`kick_client`、`ban_client`、频道增删改、`update_self`
- 信息：`get_client_details`、`get_my_permissions`、`get_server_info`、`get_stats`
- 图标/头像：`fetch_channel_icon`、`fetch_client_avatar`、`upload_avatar`、`delete_avatar`
- 文件：`list_files`、`upload_file`、`download_file`、`delete_file`
- 语音：`set_voice_enabled`、`send_voice_data`、`set_audio_state`、
  `apply_audio_config`、`audio_list_devices`、`audio_status`、`audio_set_ptt`、
  `audio_set_monitor`、`audio_stats`、`probe_mic_devices`
- 应用：`get_app_info`、`open_data_dir`、`take_deep_link`、`send_plugin_command_backend`

### 图标与头像

- 图标：频道/组/服务器图标都是频道 0 的 `/icon_<u32>`，`fetch_channel_icon`
  下载后转 data URL 并缓存。组/频道前端用注册表 `utils/icons.ts` 取用。
- 头像：DTO 带 `avatarHash`（`client_flag_avatar`）。下载路径
  `/avatar_<UID按字节 a-p 编码>`，大小上限 2MB，检测 PNG/JPEG/GIF/WebP。
- 上传：前端把图片裁剪成 256×256 JPEG（≤200KB），Rust 计算 MD5、上传到
  `/avatar_<md5>`，再 `clientupdate client_flag_avatar=<md5>`；
  本地目录缓存通过 vendor 的 `set_own_avatar()` 立即更新。
- 删除：`ftdeletefile cid=0 name=/avatar_`，再清空 flag；本地缓存同步清空。

### 文件传输主机

服务器域名可能只有 SRV。`HostLogger` 捕获 tsclient-rs 的
`connecting to server: host:port` 日志，写入 `resolved_host`。
`transfer_host()` 返回该主机（无则退回常量域名），供图标/头像/文件传输使用。
任何路径都不得把该值回传前端或写日志。

## 3. 前端侧

### App.tsx 状态分组

- 连接：`auth`、`connected`、`authError`、`latency`、`serverInfo`、`serverIcon`
- 目录：`channels`、`clients`、`activeId`、`permissions`
- 消息：`messages`、`dmMessages`、`system`、`unread`
- UI：`page`、`modal`、`profileId`、`contextMenu`、`toast`
- 设置：`settings`（localStorage 同步）
- refs：`clientsRef`、`channelsRef`、`activeIdRef`、`pageRef`、`selfUidRef`、
  `pendingSentRef`、`clientDetailsRef`、`avatarRequests`、`iconRequests`

事件回调里使用 ref 读取最新值，避免闭包过期。

### 快照应用

`applySnapshot(snapshot, focusSelf?)`：

1. 注册组图标元数据
2. DTO → 频道/成员模型
3. 基于 clid 计算加入/离开/换频道事件（含自己），按 `notifyJoinLeave` 写入系统消息，
   按 `joinLeaveSound` 播放进出提示音（`playJoinLeaveTone`，勿扰模式静音）
4. 为新成员预取 `client_details`（简介、平台、版本、DB ID、频道组、头像 hash）
5. 更新 selfUid、校正 activeId
6. 预取频道图标、组图标
7. 头像 effect 先查本地缓存，未命中再下载并写回缓存
8. `rememberClients()` 把在线成员写入联系人目录，供离线展示使用

### 成员可见性

语音连接（`client_type=0`）只会在欢迎流里收到落地频道的 `channelclientlist`，
而 `clientlist`（2568）和 `servernotifyregister`（516）都被服务器拒绝——那两个能力属于
ServerQuery 会话。真正的开关是 `channelsubscribeall`：连接成功后 `connect_server`
立刻发一次，服务器随即补推所有频道的 `channelclientlist` / `notifycliententerview`；
快照循环每 ~30 秒重发一次做无损重同步，`refresh_directory`（刷新按钮）同样先重订阅。
这样“新号只能看到自己待过的频道成员”的问题不再出现，成员进出也仍然实时更新。

### 频道树层级

`ChannelTree` 用嵌套容器渲染层级：`.tree-branch` 负责缩进与左侧引导线，
不再用 `depth * 14` 的 padding 模拟。`[cspacer]` 分隔频道仍是真实频道：
渲染成分组标题样式，但保留人数、成员列表与点击进入的能力。

`toClient()` 只有在 avatarHash 未变时才保留旧 `avatarUrl`，避免换头像后显示旧图。

### 个人资料同步

设置中的昵称与个人描述以 800ms 防抖自动调用 `updateSelf`，成功后立刻回写本地成员模型，
因此资料卡、成员列表与私聊头部会同步更新。连接成功时先用 `client_details` 的简介回填设置，
避免本地默认文案覆盖服务器已有内容（服务器是权威来源）。

### 本地持久化与在线判定

`utils/localStore.ts` 负责两件事：

- `rayspeak.avatars.v1`：`uid → { hash, url, at }`，只保留 48 条，超出按最久未用淘汰；
  `hash` 不匹配视为已换头像，回退到协议下载
- `rayspeak.contacts.v1`：`uid → { name, avatarHash, description, channelId, lastSeen }`，
  写入去抖 1.5s，60 天未出现自动过期

成员是否在线完全由当前快照推导：快照里存在即在线，不在快照但本地有私聊记录
（用联系人目录补全昵称/头像）即为离线。离线联系人保留头像与昵称，私聊输入被禁用并
明确提示「TeamSpeak 不保存离线消息」，避免出现“发出去了但没有送达”的错觉。

**注意**：这两个 store 都是本地能力，不得用于伪造服务器在线状态或历史消息。

### 消息

- 发送：先乐观插入，再 `pendingSentRef` 记录；失败回滚。
- 接收：`ts://message`。`targetMode` 1=私聊，2=频道，3=服务器。
- 去重：自己的回声按“同类型 + 同文本 + 10 秒内”移除 pending 记录并丢弃回声。
- 布局：`ChatMessage.self` 驱动 `.msg.is-self`，CSS `row-reverse` 实现右侧。
- 频道映射：`targetmode=2` 的 `target` 通常为 0，回退到 invoker 的频道。

### 深链

`ray://join/<cid>?name=<name>`：

- 聊天渲染：`MessageText` 自动识别为 `.ray-link`，派发 `rayspeak:deep-link`
- 应用内：`handleDeepLink()` → 未连接存 `deepLinkRef`，连接后 join；
  频道不存在时 `refreshDirectory` 后重试
- OS：`tauri-plugin-deep-link` + 单实例转发；冷启动通过 `take_deep_link`
- 邀请弹窗复制/私聊发送同一链接，不包含服务器地址

### 外观投影

`applySettings()` 把设置投影为 CSS 变量：`--accent`、`--radius-card`、`--panel-blur`、
`--chat-font`、`--sidebar-w`，以及面板透明度系数 `--opacity-k`（= `panelOpacity / 80`）
与 `data-contrast`。`--panel` / `--panel-strong` / `--panel-soft` 在 CSS 中用
`calc(alpha * var(--opacity-k))` 计算，因此「外观 → 纯色区域不透明度」一个滑块即可统一
调整所有纯色面板，默认 80%。

可配置项：主题、强调色、布局、卡片风格、密度、圆角、背景模糊、面板不透明度、
消息字号、侧栏宽度、高对比文字、动画、背景与内容显示开关。另有三组快速预设
（清爽 / 沉浸 / 高对比）与「恢复默认外观」。

### 房间头部快捷操作

顺序为：布局切换 → 在线状态（在线 / 离开 / 勿扰）→ 深浅色切换 → 频道动态 → 邀请 →
房间设置。在线状态写回 `presenceStatus` / `dnd`，由 `setAway` 同步到服务器；深浅色在
`light` 与 `dark` 间直接切换（`system` 时按当前解析结果取反）。

「共享」与「文件」入口当前暂时隐藏，对应的命令、弹窗与设置项仍保留，恢复时只需放回按钮。

### 语音

音频在 0.4 起是「Rust 采集 + 前端播放」的单链路结构。前端不再采集、编码或门控；
`useVoice.ts` 只负责播放。麦克风由 veRTC 内部采集独占，没有浏览器回退。

```
VolcCapture ─► ProcessorChain(高通) ─► VoiceGate ─► Encoder ─► Client::send_voice
     ▲                    │                │
     │                    └ 高通滤波        └ VAD / PTT / hold / preroll
     └ veRTC 20ms 回调 → i16/f32 → ringbuf
```

`src-tauri/src/audio/`：

| 文件 | 作用 |
|---|---|
| `mod.rs` | `AudioService`：单后台线程、命令通道、`ts://mic-activity` |
| `config.rs` | `AudioConfig`（camelCase，整体下发，不做增量补丁） |
| `capture/mod.rs` | `Capture` trait、`Frame`（48 kHz / 单声道 / f32 / 20 ms） |
| `capture/volc.rs` | 火山 veRTC 内部采集，经 `audio_volc.rs` + `shim/volc_audio.cc` 调用 SDK |
| `process/` | `Processor` 链：`HighPass`、`RnNoiseProcessor`、`DfnProcessor`（`NoiseGate` 仅供 `--mic-diag`） |
| `gate.rs` | `VoiceGate`：vad / ptt / open、保持时长、开闸前预录、起停淡入淡出 |
| `encode.rs` | `audiopus` 编码（10/20/40/60 ms，音乐模式立体声与 codec 5） |
| `stats.rs` | `AudioStats`（含 `error`）+ `AudioStatus` |

- **采集**：`veRTC` 管理设备与 3A。消息回调只把 i16 转成
  f32 压进 lock-free ringbuf，Rust 侧 20 ms 取一帧。`ansMode` 固定为 0：
  AINS 需要 joinRoom 后的房间 profile，进房会产生 RTC 时长，因此不启用。
- **降噪**：两种本地模型，均由 `Processor` 链在 Rust 内执行，48 kHz 原生、音乐模式跳过：
  `process/rnnoise.rs` 用 `nnnoiseless`（RNNoise），480 点分块、10 ms 前瞻、CPU 极低；
  `process/dfn.rs` 用 `deep-filter-rt`（DeepFilterNet3，模型内嵌、tract 纯 Rust 推理），
  480 点一跳，输出相对输入延迟 30 ms，release 约 2.5% 单核，稳态噪声抑制明显更强。
  链序 高通 → 降噪 → 门控 → 编码；`denoise` 取 `off` / `rnnoise` / `dfn`。
  两种模型共用干湿比（`denoiseMix`）；DFN 另有最大衰减（`dfnAttenDb`）与
  后置滤波（`dfnPostFilter`），运行中经 `Processor::set_params` 更新，不重建模型。
  DFN 模型解析失败时直通，不中断语音。
- **失败即静音**：SDK 缺失、AppId 缺失、设备被独占时采集直接失败，
  错误写入 `audio_stats.error` / `audio_status.error`，设置页诊断卡显示原因；
  不提供浏览器兜底——设备管理与时钟只保留一套，语义唯一。
- **门控**：`vad` 阈值由前端按「自动/手动」算好后下发；`hold` 内保持开闸；
  关闸帧做 10 ms 淡出，开闸时把最多 `preroll_ms` 的预录拼进首帧。
- **设备**：只存 veRTC 设备 ID（`nativeInput`）；找不到指定设备时直接报错。
- **诊断**：`ts://mic-activity` 驱动说话绿圈与设置页电平条；`audio_stats` 暴露
  `micActive / micDevice / micRate / micLevelDb / micGate / micFrames / micOverruns /
  denoise / error`。`--mic-diag` / `--mic-scan` 同样走 veRTC 采集。
- **自听与校准**：`audio_set_monitor` 打开后，采集线程把每帧（高通 + 降噪后、门控前）
  经 `ts://mic-monitor` 发给设置页播放并计算电平；未连接也能临时开麦。
  这样「听到的麦克风」与「发送的麦克风」永远是同一支、同一条链。
- **播放**：只有 WebView 一条路径（Chromium 音频栈 + WebCodecs Opus）；接收侧按
  `packetId` 重排、丢包用上一帧衰减掩盖、每用户独立解码器与增益。

> SDK 以 `LOAD_WITH_ALTERED_SEARCH_PATH` 从 `resources/volc` 加载，并延迟绑定
> `VolcEngineRTC.dll`；重命名 DLL 后进程仍能启动，但麦克风不可用。

**为什么删掉 cpal / SpeexDSP / 浏览器采集**：veRTC 只负责设备与 3A；AINS 需要
joinRoom（会消耗 RTC 时长），降噪改由本地 RNNoise 完成。保留第二条采集链路只会带来
设备管理与时钟漂移问题。现在只有一条采集链路，语义唯一。

### 屏幕共享（独立页面）

屏幕共享把控制面与媒体面分开：控制面复用已经连通的 TeamSpeak 连接（或用户自建的
WebSocket 中继）交换 SDP/ICE，媒体面是 WebRTC P2P，画面不进服务器。
`src/share/` 是一个单例会话（`share`），页面 `components/ScreenSharePage.tsx` 与
`components/share/*` 只负责展示与交互编排（`StudioHeader` / `StudioCanvas` /
`StudioNowbar` / `HostConsole` / `ViewerConsole` / `QualityPicker`），样式隔离在
`src/styles/share.css`；切到语音页时会话与 `RTCPeerConnection`/采集都继续存在，
所以共享不会因为换页而中断，也不碰 `useVoice` 的麦克风与 AudioContext。

共享者与观看者是两个独立状态机（对齐 Piik 的 HostPage / ViewerPage）：`host.ts`
管 phase（idle/starting/live/ending/ended/error + paused），`viewer.ts` 管 stage
（idle/joining/waiting/playing/paused/ended/error）；`index.ts` 只做房间、成员、
信令转发、观众准入的调度与共享列表。

```
ScreenSharePage ──► share/index.ts ──► protocol.ts ──► src-tauri/src/share/
   components/share/*        │                            ├─ mod.rs     房间/成员/采集命令
                             ├─ link.ts   控制面门面     ├─ link.rs    信令分片与重组
                             ├─ relay.ts  自建中继客户端  ├─ error.rs   结构化错误码
                             ├─ host.ts   共享者状态机    └─ capture.rs WGC 帧泵
                             ├─ viewer.ts 观看者状态机
                             ├─ encode.ts 编解码/码率/统计
                             └─ failure.ts 失败分类
```

- **控制面**：默认把 JSON 信令切片塞进 TeamSpeak 文本消息（私有消息单播、
  频道消息广播），由 `lib.rs` 的文本事件处理器拦截并转发给前端；命中 `RSSIG1|`
  的消息不会进入聊天记录。也可以换成浏览器 WebSocket 自建中继（`server/share-relay/`）。
- **媒体面**：共享者对每个观众一条 `RTCPeerConnection`，STUN 直连；打洞失败由默认内置的公共 TURN 兜底，可换自建节点或清空禁用；
  没有 TUN、没有提权 helper、没有虚拟网卡。
- **房间** = `sha256(server + channel_id)` 的前 6 字节，只在 Rust 计算；
  成员表来自 TeamSpeak 目录快照（只算 `client_type=0` 的同频道连接）。
- 采集是拉取式：前端轮询最新帧，Rust 做一次 GPU 读回 + CPU 缩放 + JPEG 编码。
- 旧实现的 EasyTier 组网、本地 STUN、TCP 信令 mesh、`--share-helper` 全部删除。

## 4. 打包与图标

- 窗口：无边框、透明、`minWidth 1080 × 700`
- 图标：`src-tauri/icons/` 由根目录 `logo.png` 通过 `npx tauri icon` 生成
- 网页内 logo：`public/logo.png`（透明圆角 256px）
- 安装包：NSIS，currentUser 模式

## 5. 修改建议

- 新功能先判断是“协议真实能力”还是“本地 UI 能力”，不要混用文案。
- 协议调用集中在 Rust command 中，TS 端只通过 `protocol.ts`。
- 不要让 `App.tsx` 继续无序膨胀：可把消息、目录、deep link 拆为 hooks，
  但迁移时保持 ref/回调语义。
- 改快照数据结构时同步更新 `protocol.ts` DTO 与 `utils/live.ts` 映射。
