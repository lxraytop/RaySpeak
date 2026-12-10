# 应用音频共享

把「其他应用正在播放的声音」（QQ 音乐、网易云音乐、浏览器……）混进**语音上行**，
和麦克风一起发给同频道成员。不是屏幕共享里的系统声音：那条链路走 WebRTC（STUN/TURN），
这条链路走 TeamSpeak 语音流。

## 为什么是混音，不是第二条流

一个 TeamSpeak 连接只有一路语音流（`Client::send_voice`）。要「同时」发麦克风和应用
音频，只有两个办法：开第二个客户端连接（需要第二条身份 + 服务器权限，等于一个音乐
机器人），或者**在编码前把两条 PCM 混成一路**。这里选后者：

```
veRTC 麦克风采集 48k/mono ──► 处理链（高通→降噪）──► 混音 ──► 门控 ──► Opus 编码 ──► send_voice
                                                        ▲
WASAPI 进程回环 48k/stereo ──► 下混 mono ──► 环形缓冲 ───┘（× 用户音量）
```

好处：零协议改动、零额外连接、对端不需要任何适配；代价：应用音频和语音共用同一个
编码器，所以共享期间要把编码参数临时切到音乐（见下）。

## 修改的模块

| 位置 | 改动 |
| --- | --- |
| `src-tauri/src/audio/appshare/mod.rs` | 新增。`AppTarget` / `AppShareStatus` 类型与平台分派 |
| `src-tauri/src/audio/appshare/windows.rs` | 新增。WASAPI 进程回环采集、音频会话枚举、进程名解析 |
| `src-tauri/src/audio/appshare/stub.rs` | 新增。非 Windows 占位（保证 `cargo check`） |
| `src-tauri/src/audio/mod.rs` | 命令通道（`ShareStart/ShareStop/ShareVolume/ShareStatus`）、混音、门控强制、编码参数切换、状态与事件、`teardown` 释放 |
| `src-tauri/src/audio/gate.rs` | `VoiceGate::set_force()`：共享期间无视 VAD/PTT 常开；`mix_into()` 有单测 |
| `src-tauri/src/lib.rs` | 5 个命令：`app_share_targets / start / stop / set_volume / status` |
| `src/protocol.ts` | `AppShareTargetDto` / `AppShareStatusDto` 与调用封装 |
| `src/hooks/useAppShare.ts` | 新增。列表/状态/启停的共用逻辑（设置页与语音条共用，状态不会两处不一致） |
| `src/components/AppShareQuick.tsx` | 新增。语音条中间的快捷入口（目标列表、停止、音量） |
| `src/components/AppShareCard.tsx` | 新增。设置页的详细面板（目标、开关、音量、电平、诊断） |
| `src/components/SettingsPage.tsx` | 在「语音与音频」里挂载详细面板（采集诊断之前） |
| `src/components/VoiceBar.tsx` | 移除房间布局切换，中间改成「共享电脑音频」入口 |
| `src/components/TitleBar.tsx` + `src/styles.css` | 顶部栏不再有布局切换（布局改在房间头/设置页/快捷键）；共享入口与浮层的样式 |
| `src/settings.ts` | `appShareVolume`（0..150）与 `appShareTargetExe`（按进程名记忆目标） |
| `src/components/ui.tsx` | `Select` 增加可选 `disabled` |

## 关键实现

### 1. 采集：WASAPI 进程回环（Win10 2004+）

`ActivateAudioInterfaceAsync(... VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK ...)`，两种模式：

- **整个系统**：`PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE` + 本进程 PID。
  排除自身是关键——否则 RaySpeak 播放的队友语音会被重新采进上行，形成回声。
- **单个应用**：`PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE` + 目标 PID。

`Initialize` 必须同时带 `AUDCLNT_STREAMFLAGS_LOOPBACK`（缺了返回
`AUDCLNT_E_INVALID_STREAM_FLAG` 0x88890021）、`AUTOCONVERTPCM`、`SRC_DEFAULT_QUALITY`，
让设备按 48 kHz / 立体声 / f32 输出，省掉自写重采样。激活参数必须用 `CoTaskMemAlloc`
分配后塞进 `PROPVARIANT` 的 `VT_BLOB`——windows-rs 的 `PROPVARIANT` 实现了 Drop，
会 `CoTaskMemFree(pBlobData)`，指向栈上会让进程以 `STATUS_HEAP_CORRUPTION` 退出。

采集线程（COM MTA + 事件驱动）把交织立体声**立即下混成单声道**放进 1 秒环形缓冲。
下混而不是保留双声道：语音上行是单声道，编码器的 `stereo` 只是把 mono 复制两份。

### 2. 目标列表

`IMMDeviceEnumerator` → 默认播放设备 → `IAudioSessionManager2` → 每个会话
`IAudioSessionControl2`：取 PID（排除自身与系统会话）、`GetState()` 只丢
`AudioSessionStateExpired`，再用 `OpenProcess` + `QueryFullProcessImageNameW` 拿进程名。

保留「会话还在但暂停」的应用（`playing=false`，界面上标「未在播放」）很重要：
用户往往会先暂停音乐再选目标，恢复播放后同一个回环会话就有声了。正在出声的排在
最前面，一眼能看到「现在能共享什么」。常见播放器的可执行名对不上产品名
（`cloudmusic` → 网易云音乐），在 `friendly_name()` 里补映射。枚举在独立线程里做
（自带 COM 初始化），不占用音频引擎线程。

### 3. 混音与门控

- 混音点在**处理链之后、门控之前**，于是音乐不会被 RNNoise/DFN 当噪声压掉，
  也不会被高通削掉低频；同时它能被算作「有效信号」，让 VAD 不会把流关掉。
- `VoiceGate::set_force(true)`：共享期间无视输入方式与 VAD 常开（音乐是连续信号，
  用 VAD 会一顿一顿）。停止共享后立刻恢复原行为。
- 静音语义：`input_muted` **只静音麦克风**（混音前把麦克风样本清零，同时把门控的
  muted 解除），应用音频由自己的停止按钮和音量控制。设置页有明确提示，避免误解。
- 麦克风仍守自己的规则：共享期间整条流虽然常开，但「按键说话」没按下时麦克风样本
  是 0（只发音乐）。否则 PTT 用户一开始共享音乐，麦克风就变成常开了。
- 说话时**侧链闪避**音乐 10 dB（`DUCK_GAIN` / `DUCK_THRESHOLD_DB`），逐样本平滑。
  这是「语音质量不被音乐拖垮」的关键，也是避免两路信号一起顶到限幅器。
- 读取端是实时重采样（`Drift`），不会丢样本也不补零；真的断流时保持上一个样本并计入
  `underruns`，绝不阻塞麦克风的 20 ms 节拍。

### 4. 编码参数

共享期间 `encoder_config()` 把编码器临时切成音乐参数：`Application::Audio`、
`codec 5`、码率不低于 96 kb/s；停止共享后重建回用户配置的语音参数。
codec 4↔5 的切换本来就有解码器重建逻辑（`useVoice.ts` 在声道数变化时会重建
`AudioDecoder`），对端最多一次极短的衔接。

### 5. 为什么会有「卡顿 / 电流声」，怎么修掉的

按严重程度列，前两条都是**代码自己制造的失真**：

1. **硬丢样本的漂移纠正（最严重）**：麦克风走 veRTC 的重采样时钟，回环音频走播放
   设备时钟，几十~几百 ppm 的漂移是必然的。第一版每 20 ms 直接取 960 个样本，取不满
   就补零；第二版改成「缓冲偏高就丢 1 个样本」——两者都会在波形上留下台阶，听感就是
   持续的电流声 / 咔嗒。现在是**实时重采样**（`Drift`）：维护一个 0..1 的插值相位，
   缓冲偏高就把步进调到 1.000x~1.003x，偏低就 0.997x~1.0x，死区（±10 ms）内步进
   恒为 1.0、相位为 0，输出就是原始样本（`deadband_is_sample_exact` 单测守着）。
   最大变速 0.3%（约 5 音分），听不出音高变化。目标缓冲 80 ms，超过 300 ms 才硬对齐。
2. **硬削波**：混音后 `clamp(-1, 1)`，而编码前本来就有软限幅（`limit()`，0.7 以上走
   tanh）。先硬切再软限幅等于双重失真，人声一叠加音乐就「炸」——已改成线性叠加，
   限幅只留软的那一层。
3. **人声被音乐压着**：音乐基本是满刻度母带，和麦克风相加后长期顶在限幅器上，人声
   听起来又闷又糊。现在做**侧链闪避**：麦克风电平高于 −42 dBFS 时，音乐在 15 ms 内
   压到 −10 dB，说完 450 ms 内抬回来（逐样本平滑，没有增益台阶）。默认共享音量也从
   100% 降到 80%，留出余量。
4. **每帧预算**：共享期间编码走音乐参数（codec 5 / ≥96 kb/s），复杂度从 10 降到 8；
   音频引擎线程与采集线程各抬一档优先级（HIGHEST / ABOVE_NORMAL），减少被系统抢走
   导致的掉帧。降噪（尤其 DFN）本身仍可能超 20 ms/帧，那时是整条上行都卡——用设置页
   「处理耗时」一栏可以直接看出来。
5. **启动阻塞**：等 WASAPI 激活的上限 2.5 s → 1.5 s（实测通常 <200 ms）。

诊断：`AppShareStatus` 现在带 `tickMs`（混音 + 编码的每帧耗时，近 1 秒均值）和
`bufferedMs`（缓冲深度）。`tickMs` 接近 20 就是 CPU 问题，稳定在个位数说明瓶颈在
时钟/网络；`bufferedMs` 正常应在 60~100 之间小幅浮动。

另外，`< -70 dBFS` 的样本不再算「有声音」：应用暂停时回环仍会送静音包，早先按包
刷新时间戳，界面永远等不到「当前没有声音输出」的提示。

### 6. 异常与提示

| 情况 | 表现 |
| --- | --- |
| 系统不支持（< Win10 2004） | 启动直接失败，错误里写明版本要求 |
| 目标应用没有出声 / 已退出 | `idleMs > 2s` 提示「当前没有声音输出」，`> 8s` 提示可能暂停/独占/DRM |
| 采集线程中途异常 | `ts://app-share` 事件 `state=error`，设置页与主界面 toast |
| 未连接 / 演示模式 | 按钮禁用并说明原因；后端也会拒绝（没有上行节拍就没有混音） |

### 7. 资源释放

`teardown()`（断连、关闭麦克风、`mic_enabled=false`）先 `stop_share()` 再停采集；
`stop_share()` 置停止标志后**不 join** 采集线程——它最多在一次 200 ms 事件等待后
自行退出并释放 `IAudioClient`；join 会阻塞音频引擎线程，直接造成上行断帧。
设置页每 1.2 s 轮询 `app_share_status`，因此外部停止（断连）会立刻反映到界面。

## 兼容性与权限

- 需要 Windows 10 2004（build 19041）及以上；更早版本没有进程回环 API。
- 不需要管理员权限，也不弹系统授权框（这是回环采集，不是麦克风）。
- 受 DRM 保护的内容（部分音乐/视频）回环为静音，表现为「一直没声音」。
- 独占模式（WASAPI exclusive）目标无法采集。
- 外放会形成回声：采集的是系统混音输出，扬声器声音会被麦克风二次采集，建议戴耳机。

## 手工验证

1. 连接服务器，进入有他人的频道；打开「设置 → 语音与音频 → 应用音频共享」。
2. 播放音乐，点「刷新列表」，确认列表里出现该应用；选它 → 开始共享。
3. 对端应能听到音乐 + 你的麦克风；语音条右侧出现共享标记。
4. 拖音量滑杆，对端听到的音量应跟随变化；本机播放音量不受影响。
5. 按静音：麦克风停止，音乐继续；点「停止共享」：音乐停止。
6. 共享中点「断开连接」，再重连：状态应回到未启动，且没有残留回环会话。
