# 任务：RaySpeak 音频子系统重写（分层重构 + veRTC 接骨）

> 这是 `docs/TASK-audio-volc.md` 的强化版。**取代**前者执行，前者只保留其中的实测数据与已知坑。
> 本文档授权对音频子系统做**结构性重写**，但不授权改动 TeamSpeak 协议、UI 视觉与屏幕共享。

> ⚠️ **路径说明（开工第一件事）**
> 本文档里的绝对路径基于当前这台机器。若在新目录下重构：
> 1. 先执行「附录 D：在新目录初始化」；
> 2. 把全文的 `F:\ProjectAI\_rs_gh` 替换为你的新目录；
> 3. 用「附录 A」逐条确认参考资源仍然存在，缺什么按「附录 C」重新获取。
>
> 参考实现的入口：**附录 A 路径表** → **附录 B NN 结构速查** → **附录 C 火山 SDK 获取**。
> 不要凭本文档的描述臆测实现，需要细节时直接去附录里指出的文件读。
>
> 📌 **实施结论（0.4）**：`setAnsMode` 在只取 `onRecordAudioFrame`、不进房时
> 不作用于回调帧（0/3/4 档实测电平一致）；进房会产生 RTC 时长，因此 **AINS 未采用**，
> 降噪改为本地 `nnnoiseless`（RNNoise），详见 `docs/CHANGELOG.md`。本文档其余部分
> 描述的目标架构仍然有效。

---

## 0. 范围声明

### 允许推翻

- `src-tauri/src/audio.rs`（1131 行）整体废弃，按分层重写
- 删除 `SpeexApm`（aec-rs-sys FFI 裸指针）、`nnnoiseless`(RNNoise)、自建 `resample_into` + ±0.5% 时钟漂移伺服
- 删除 `cpal` 采集路径（理由见 §2）
- 重写 `NativeAudioConfig` 为新的 `AudioConfig`

### 绝对不许动

- `src-tauri/vendor/tsclient-rs/`、`Client::send_voice` 的音视频包格式与调用时序
- 屏幕共享模块 `src-tauri/src/share/`
- UI 视觉、交互、主题、布局
- `AGENTS.md` 第 1/2 条（服务器地址保密、密码不落地）

---

## 1. 关于「复刻 NN 的定制 AI 降噪」——结论：不做，用等价方案

| 层级 | 可行性 | 结论 |
|---|---|---|
| 直接加载 NN 的 `tcnunet_denoise_espresso_44k_speechpro_middle_v1.3.model` | ❌ | 该模型由 NN 自研 SDK（nnrtc）通过私有参数 `volc_model_filepath` 加载；veRTC 公开 API **没有**指定自定义模型的入口，且模型与 AppId 授权绑定 |
| 逆向模型格式后自建推理 | ❌ 不做 | espresso 格式是公开的，但权重受著作权/商业秘密保护；且没有训练数据无法继续迭代，工程与法律风险都不划算 |
| 复刻**算法族**并用等价权重 | ✅ | 该模型是 TCN-UNet（CRN 系）。等价方案见下 |

**等价方案二选一，二选一即可，不要都做：**

- **方案 A（推荐，已实测可用）**：用 veRTC 自带的 AINS（`AUDIO_MODEL/models/common_ainr.model` + `crn.model`）。与 NN 同代同族、同一个推理运行时（实测 SDK 打印 `espresso version 2.12.84 / ByteNN 3.4.26`），差异只在权重与调优。
- **方案 B（备选，纯本地无授权风险）**：DeepFilterNet3（`deep_filter` crate，纯 Rust + tract）。可自己微调，但听感与 AINS 不同，且不附带啸叫抑制/去混响。

**本任务的实现主线是方案 A。** 但架构上必须留出方案 B 的插槽（见 `Processor` trait），不要写死。

> 不要试图训练自己的降噪模型。没有万小时级带噪语料与多卡算力，产出一定劣于现成模型，属于无效投入。

---

## 2. 为什么删掉 cpal

当前 `audio.rs` 里有三套采集：WebView(`getUserMedia`)、cpal 原生、以及即将加入的 veRTC。
删除 cpal 的理由：

1. **AI 降噪只能作用于 veRTC 自己的采集器**（实测：外部推帧时 `ansMode=3` 输出 −111 dBFS 数字静音）。保留 cpal 等于保留一条永远拿不到 AI 降噪的死路。
2. cpal 存在的历史理由是「WebView 采集不可控」。现在可控性由 veRTC 提供。
3. 三套采集 = 三倍设备管理、三倍时钟问题、三倍回归面。`AGENTS.md` #18 里那一大段时钟漂移/重采样伺服正是这套复杂度的产物，属于本次要消灭的对象。

**回退链改为两级**：`veRTC` → 失败则 `WebView`。不再有 cpal 层。

---

## 3. 现状解剖（哪些是资产，哪些是债）

| 现有代码块 | 处理 | 理由 |
|---|---|---|
| `Worker` tick 线程 + `pending_send` + `Client::send_voice` 调用点 | **保留**（抽成 `VoicePipeline`） | 与协议耦合，是正确设计 |
| `MicEncoder`（audiopus，480 样本/10ms） | **保留并重构** | 编码参数可对齐 NN（48k/mono/20ms/48kbps） |
| VAD / PTT / `mic_gate` / `voice_hold_ms` / preroll | **保留并重写为 `VoiceGate`** | 业务价值，与降噪无关 |
| `mic_level_db` / `AudioStats` | **保留字段语义**，改由新模块产出 | 前端说话绿圈依赖它 |
| `SpeexApm`（裸指针 + `unsafe impl Send`） | **删除** | veRTC 提供 3A，不需要 |
| `nnnoiseless`（RNNoise） | **删除** | 被 AINS 取代 |
| `resample_into` + 时钟漂移伺服 | **删除** | veRTC 固定输出 48 kHz |
| `pick_input_config` + 设备名匹配 | **删除** | 设备由 veRTC `IAudioDeviceManager` 管理 |
| `open_input_stream`（cpal） | **删除** | 同上 |
| `MicCapture` 结构 | **删除** | 被 `VolcCapture` 取代 |

删除的依赖：`cpal`、`aec-rs-sys`、`nnnoiseless`。
（`aec-rs-sys` 移除后 `CMake`/`libclang` 的构建依赖也随之消失，构建链简化——顺带解决 `AGENTS.md` 里那一堆 cmake 报错。）

---

## 4. 目标架构

```
src-tauri/src/audio/
  mod.rs            对外只暴露 AudioService（start/stop/config/stats）
  config.rs         AudioConfig + serde 默认值
  capture/
    mod.rs          trait Capture
    volc.rs         veRTC 实现（调用 audio_volc.rs 的 shim 封装）
    webview.rs      占位：帧由前端 IPC 注入
  process/
    mod.rs          trait Processor + Chain
    noop.rs         veRTC 路径用（SDK 已处理）
    dfn.rs          【只留 trait 实现空壳 + feature gate，不实现】
  gate.rs           VoiceGate：VAD / PTT / hold / preroll
  encode.rs         Encoder（audiopus）
  stats.rs          AudioStats 汇总
audio_volc.rs       libloading 动态加载 VolcEngineRTC.dll + 安全封装
shim/volc_audio.cc  C++ 导出层（编译进 lib）
```

### 4.1 关键 trait（照此实现，不要自创）

```rust
/// 48 kHz / 单声道 / f32，20 ms 一帧 = 960 样本
pub struct Frame {
    pub pcm: Vec<f32>,
    pub ts_us: i64,
}

pub struct DeviceInfo { pub id: String, pub name: String, pub is_default: bool }

pub trait Capture: Send {
    fn start(&mut self) -> Result<(), String>;
    fn stop(&mut self);
    fn devices(&mut self) -> Result<Vec<DeviceInfo>, String>;
    fn select_device(&mut self, id: &str) -> Result<(), String>;
    fn set_gain(&mut self, gain: f32);          // 0.0..1.0
    /// 阻塞至多 timeout，返回一帧；None = 超时
    fn poll(&mut self, timeout: Duration) -> Option<Frame>;
}

pub trait Processor: Send {
    fn process(&mut self, frame: &mut Frame);
    fn name(&self) -> &'static str;
}

pub struct GateConfig {
    pub mode: GateMode,        // Vad | PushToTalk | Open
    pub threshold_db: f32,
    pub hold_ms: u32,
}

pub struct VoiceGate { /* 内部持有 preroll、hold 计时、门增益 */ }
impl VoiceGate {
    pub fn new(cfg: GateConfig) -> Self;
    /// 返回 (是否开闸, 处理后的帧)；闭闸时返回 None（不发送）
    pub fn apply(&mut self, frame: Frame, now: Instant) -> (bool, Option<Frame>);
}
```

### 4.2 数据流

```
Capture(poll) ──▶ ProcessorChain ──▶ VoiceGate ──▶ Encoder ──▶ sink: impl Fn(Vec<u8>, i32)
                                                                        │
                                                              Worker::pending_send
                                                                        ▼
                                                            Client::send_voice（不改）
```

`AudioService` 持有一个后台线程跑这个循环，对外用 channel 收配置变更、用 `Arc<Mutex<AudioStats>>` 上报。

---

## 5. C++ shim 规格（同前，此处收敛）

```c
void* rs_volc_init(const char* app_id, const char* model_root, FrameCb cb, void* user);
int   rs_volc_start(void* h);
int   rs_volc_stop(void* h);
int   rs_volc_set_ans(void* h, int mode);            // 0..4，3 = AI
int   rs_volc_list_devices(void* h, char* out, int cap);
int   rs_volc_set_device(void* h, const char* device_id);
int   rs_volc_set_gain(void* h, int gain_0_100);
void  rs_volc_destroy(void* h);
```

约束：
- `EngineConfig.is_game_scene` 必须 `false`（`true` 会让 `startAudioCapture()` 返回 −13）
- 编译必须带 `/DWIN32 /D_WIN32`
- 只实现 `onRecordAudioFrame`；**不要**用 `onRecordAudioFrameOriginal`
- 回调线程内只做 memcpy 进 ringbuf，禁止加锁/分配/日志
- 20 ms 一帧，Rust 侧拆成两个 480 样本喂编码器

---

## 6. 迁移阶段

### S0 — 基线固化（0.5 天，必须先做）

1. 用**现有实现**录三段基线：安静房间、键盘敲击、外放音乐，各 10 s，存 `docs/audio-samples/baseline/`（不入 Git）。
2. 记录当前 `AudioStats` 的 `mic_frames`、`mic_level_db` 曲线作为回归参照。
3. 记录当前端到端延迟（说一句话，量 `send_voice` 到对端 `ts://voice` 的时间差）。

**没有基线就不要往下走**，否则"变好了还是变坏了"无法判断。

### S1 — 骨架重构（1 天，行为不变）

1. 按 §4 建目录与 trait，把现有 cpal 采集包进 `capture::cpal`（临时），业务层搬进 `gate.rs`。
2. `AudioService` 对外接口与现有 Tauri command 保持一致，`AudioStats` 字段不变。
3. 此阶段**音质与行为必须与改动前完全一致**（对比 S0 基线）。

### S2 — veRTC 接入（1 天）

1. 实现 `capture::volc`，默认启用。
2. 失败自动回退 `webview`；回退时打印明确原因到日志（不含任何地址信息）。
3. `NoopProcessor` 占位，`ProcessorChain` 为空。

### S3 — 删除旧路径（0.5 天）

1. 删 `SpeexApm`、`nnnoiseless`、`resample_into`、时钟伺服、`cpal` 及其依赖。
2. 更新 `Cargo.toml`，确认 `cargo tree` 里不再有 `aec-rs-sys` / `cpal` / `nnnoiseless`。
3. 同步更新 `AGENTS.md` #18（其中的时钟漂移/重采样描述已失效）。

### S4 — 前端与配置（0.5 天）

1. `AudioConfig` 前端镜像：`captureBackend: 'volc' | 'webview'`、`ansMode: 0-4`。
2. **必须加入 `AUDIO_PROFILE_KEYS`**（`AGENTS.md` #19）。
3. 设置页「音频」新增「AI 降噪（火山）」卡片：开关 + 档位 + 设备下拉 + 可用性提示。
4. 删除已无意义的 UI：旧「降噪方式」五选一里 `speex` / `rnnoise` 两项退役。

### S5 — 打包（0.5 天）

1. `scripts/volc:fetch.mjs` 拉取并校验 SDK（SHA256 清单），产物进 `src-tauri/resources/volc/`，**不入 Git**。
2. `tauri.conf.json` resources 挂载；运行时路径 `resource_dir()/volc/`。
3. 只带 `VolcEngineRTC.dll` + `RTCFFmpeg.dll` + `pthreadVC2.dll` + `AUDIO_MODEL/models/`（≈66 MB），**不要带 `effect.dll`**。

### S6 — 验收（1 天）

| 项 | 标准 |
|---|---|
| 听感 | 与 S0 基线 A/B，键盘/风扇/外放音乐三类噪声明显下降，人声无金属感、无断续 |
| 电平 | 同一输入下 `mic_level_db` 与基线偏差 ≤ 3 dB |
| 延迟 | 采集到 `send_voice` P95 ≤ 90 ms |
| CPU | 说话时单核 ≤ 8% |
| 稳定 | 连续 2 h，无 ringbuf 溢出、无内存增长、无设备丢失后不恢复 |
| 回退 | 重命名 DLL → 冷启动 → 自动走 webview，麦克风可用 |
| 构建 | `typecheck` / `audio:check` / `cargo test --lib` / `app:build` 全绿 |

---

## 7. 影子模式（强烈建议）

S2 完成后，加一个仅调试可用的开关：**同时启动 veRTC 与 WebView 两条采集**，只发送其中一条，另一条把 PCM 落到文件。

用途：
- 同一时刻、同一声源下直接对比两条链路的波形/频谱/电平；
- 无需求人反复说话就能证明「新链路更好」；
- 出问题时能立刻定位是采集、处理还是编码。

注意：两条链路会抢同一支麦克风（`AGENTS.md` #18 已有此坑），WebView 侧只能在 veRTC 停止时才开，**影子模式仅用于离线对比，不用于实时双跑**。改为「交替 5 s」采集并各自落盘。

---

## 8. 禁止事项

1. 不要引进 `joinRoom` / Token / 任何云端鉴权（必须保持全本地）
2. 不要试图加载或逆向 NN 的 `.model` 文件
3. 不要自己训练降噪模型
4. 不要改 `Client::send_voice` 的调用时序与包格式
5. 不要在回调线程里做重活
6. 不要把 SDK 二进制与模型提交进 Git
7. 不要为了"看起来更干净"顺手改屏幕共享模块

---

## 9. 交付物

- [ ] `src-tauri/src/audio/{mod,config,gate,encode,stats}.rs`
- [ ] `src-tauri/src/audio/capture/{mod,volc,webview}.rs`
- [ ] `src-tauri/src/audio/process/{mod,noop}.rs`
- [ ] `src-tauri/src/audio_volc.rs` + `src-tauri/shim/volc_audio.cc` + `src-tauri/build.rs`
- [ ] 删除 `audio.rs` 与 `cpal` / `aec-rs-sys` / `nnnoiseless` 依赖
- [ ] 前端配置项与设置页卡片（含 `AUDIO_PROFILE_KEYS`）
- [ ] `scripts/volc-fetch.mjs` + `tauri.conf.json`
- [ ] `docs/ARCHITECTURE.md` 更新音频章节（含新分层图）
- [ ] `docs/CHANGELOG.md` 记录实测数据与 A/B 结论
- [ ] `AGENTS.md` 改写 #17/#18（旧结论已失效）

---

## 10. 给执行 Agent 的第一条指令

> 先做 S0，只录基线、只记录数字，**不要改任何代码**。
> 基线数据贴给我确认后再进 S1；S1 结束时必须证明"行为零变化"（对比基线），
> 否则不许进 S2。每个阶段的验收不通过就停下报告，不要跳阶段。

---
---

# 附录 A — 本地资源路径总表

开工前逐条 `dir` 确认。✓ = 已存在（2026-11-16 核实）。

| 用途 | 绝对路径 | 说明 |
|---|---|---|
| **① 参考实现（NN 客户端）** | | |
| NN 安装目录 | `F:\ProjectAI\nn\NN_5.67.0.605_pc` ✓ | 雷神加速器 5.67，只读参考，**不要修改** |
| 主进程 / preload 包 | `…\resources\app.asar` ✓ | 9.9 MB |
| 渲染层包 | `…\resources\renderer.asar` ✓ | 92 MB |
| 原生插件根 | `…\resources\addon\` ✓ | 6 个 hash 目录 |
| ★ 音频 / RTC 原生库 | `…\resources\addon\773cec25f0fd592d\` ✓ | 见下表 |
| ★ NN 定制降噪模型 | `…\addon\773cec25f0fd592d\model\tcnunet_denoise_espresso_44k_speechpro_middle_v1.3.model` ✓ | 1.5 MB，**只看不加载** |
| 解包产物 | `F:\ProjectAI\nn\_extract\app_asar\` `…\renderer\` ✓ | asar extract 结果 |
| ★ 美化后的可读源码 | `F:\ProjectAI\nn\_extract\pretty\` ✓ | 三个文件，见附录 B |
| 解包工具 | `F:\ProjectAI\nn\_extract\node_modules\.bin\asar` ✓ | |
| 美化工具 | `F:\ProjectAI\nn\_extract\fmt\node_modules\.bin\prettier` ✓ | |
| **② 火山引擎 SDK** | | |
| ★ Windows SDK 全量 | `F:\ProjectAI\_volc_probe\win64\VolcEngineRTC_Windows_3.60.107.2100\VolcEngineRTC\` ✓ | include / lib / bin |
| 头文件入口 | `…\include\bytertc_engine.h` ✓ | 引擎 API |
| 音频帧回调 | `…\include\rtc\bytertc_audio_frame.h` ✓ | `IAudioFrameObserver` |
| 导入库 | `…\lib\x64\VolcEngineRTC.lib` ✓ | 89 KB |
| 运行库 | `…\bin\x64\` ✓ | 123 MB 全量 |
| AI 降噪模型 | `…\bin\x64\AUDIO_MODEL\models\` ✓ | `common_ainr.model` / `crn.model` 等 11 个 |
| ★ 探针工作区（最小可运行集） | `F:\ProjectAI\_volc_probe\verify\` ✓ | 直接可复用 |
| ├ 头文件 / 导入库 / DLL | `verify\include` `verify\lib` `verify\bin` ✓ | 已裁剪到能跑 |
| ├ 探针源码 | `verify\probe.cc`（内采）、`probe2.cc`（推帧）、`probe3.cc`（进房） ✓ | |
| └ ★ 实测报告 | `verify\RESULT.md` ✓ | 所有 dB 数据出处 |
| Electron SDK（只用来查 `.d.ts`） | `F:\ProjectAI\_volc_probe\package\` ✓ | npm 包只是下载器，**没有二进制** |
| **③ 待重构仓库** | | |
| RaySpeak | `F:\ProjectAI\_rs_gh` ✓ | 或你复制出的新目录 |

### `addon\773cec25f0fd592d\` 内容

```
nnrtc_electron_sdk.node   20 MB   N-API 桥（内含裁剪 libwebrtc + APM + mediasoup 客户端）
NNScreenCapture.dll       553 KB  DXGI Desktop Duplication / PrintWindow / BitBlt
NNWinrtCapture.dll        433 KB  Windows.Graphics.Capture (WGC)，BGRA→NV12
NNWinDShow.dll            712 KB  DirectShow
NNCaptureHelper.exe       574 KB  独立进程捕获助手
bdaudioeffect.dll         7.5 MB  字节 SAMI 音效（含 SAMIDenoiseV2）
ZSE.dll                   7.4 MB
model\tcnunet_denoise_espresso_44k_speechpro_middle_v1.3.model   1.5 MB
```

---

# 附录 B — NN 客户端结构速查

### B.1 重新解包 + 美化（如需核对最新版）

```bash
cd F:/ProjectAI/nn/_extract

# 1) 列目录
./node_modules/.bin/asar list "F:/ProjectAI/nn/NN_5.67.0.605_pc/resources/app.asar"

# 2) 解包
./node_modules/.bin/asar extract "F:/ProjectAI/nn/NN_5.67.0.605_pc/resources/app.asar" app_asar
./node_modules/.bin/asar extract "F:/ProjectAI/nn/NN_5.67.0.605_pc/resources/renderer.asar" renderer

# 3) 美化（产物在 pretty/）
./fmt/node_modules/.bin/prettier --parser babel --print-width 140 \
    app_asar/dist/electron/dd8d9cae1bb33db1.js > pretty/rtc-manager.js
./fmt/node_modules/.bin/prettier --parser babel --print-width 140 \
    renderer/js/electron.Cj6sfvYo.js > pretty/electron.js
./fmt/node_modules/.bin/prettier --parser babel --print-width 140 \
    app_asar/dist/electron/main.js > pretty/main.pretty.js
```

### B.2 关键代码位置（行号是美化后产物，**以函数名/关键词为准**）

**`pretty/rtc-manager.js`**（原 `app.asar/dist/electron/dd8d9cae1bb33db1.js`，即 mainPreload）

| 关键词 | 约行号 | 内容 |
|---|---|---|
| `class NNRtcManager` / `extends i` | 3094 | RTC 管理器主类 |
| `getRecordingDeviceList` / `getPlayoutDeviceList` | 3396 | 麦克风/扬声器枚举 |
| `openScreenShare` / `updateScreenShareWindow` | 3409 | 屏幕共享控制 |
| `setEnabledNoiseSuppressor` | 3370 | AI 降噪开关（布尔） |
| `NNRtc_AInoiseMode` | 4320 | `Disabled / VOLC / AGORA` 枚举 |
| `NNRtcApmConfig`（`class D`） | 4388 | `aec/agc/ans/ansLevel/targetLevelDbfs/compressionGainDb` 默认值 |
| `window.nn_rtc` / `enableLogPath` | 6945 | 注入 volc 模型路径 `volcResPath` |

**`pretty/electron.js`**（原 `renderer.asar/js/electron.Cj6sfvYo.js`，媒体总线）

| 关键词 | 约行号 | 内容 |
|---|---|---|
| `const qi = { "720*30": 2e6 … }` | 152 | 屏幕共享码率表 |
| `enableAIDenoise` | 353 | `setEnabledNoiseSuppressor(bool, kKitTypeLive)` |
| `applyApmConfig` | 358 | 3A 配置下发 |
| `getMicphones` / `getSpeakers` | 389 / 395 | 设备列表封装 |
| `publishStream` / `makeAudioProducer` | 459 / 477 | 上麦与建 producer |
| `switchMic` / `switchSpeacker` | 547 / 580 | 设备切换 |
| `NRTC_GET_MONITOR_SCREEN_SHOT` 等 IPC | 2988 | 缩略图枚举 |

**`pretty/main.pretty.js`**（原 `app.asar/dist/electron/main.js`）

| 关键词 | 约行号 | 内容 |
|---|---|---|
| `shareScreenPreload` 窗口创建 | 75102 | 共享悬浮条（192×32，alwaysOnTop） |
| `contextIsolation: !1` + `webSecurity: !1` | 73592 | 不安全窗口配置（反面教材） |
| `mainPreload` / `preload` 映射 | 72882 | 四个 preload 的对应关系 |

**`renderer/js/index.Nn_WCfEx.js`**（8.3 MB，Vue 业务层，**无行号，只能按关键词搜**）

| 关键词 | 内容 |
|---|---|
| `rtcWindowList` | 共享选源弹窗、1 s 轮询缩略图 |
| `screenShareOptions` | 清晰度预设（自动/标清/高清/2K）与帧率 |
| `compatibilityTips` / `50005` | 屏幕共享兼容性分级提示 |
| `AIDenoise` / `userConfig` | 降噪音效开关默认值 |
| `MediaRecorder` + `decodeAudioData` | 语音消息录制（16 kHz WAV） |

### B.3 原生库证据（一条命令即可自证）

```bash
cd "F:/ProjectAI/nn/NN_5.67.0.605_pc/resources/addon/773cec25f0fd592d"

# 导出 API 全集
strings -n 8 nnrtc_electron_sdk.node | grep -E \
  "^(applyApmConfig|setEnabledNoiseSuppressor|getRecordingDeviceList|setRecordingDeviceNew|openScreenShare|makeAudioProducer|startAudioCapture)$" | sort -u

# 3A 与 AI 降噪实现（libwebrtc + 火山）
strings -n 6 nnrtc_electron_sdk.node | grep -E \
  "aec3/echo_canceller3|agc2/adaptive_digital|ai_noise_volc|agc_volc|ai_noise_suppressor"

# 字节 SAMI 音效库
strings -n 6 bdaudioeffect.dll | grep -i "SAMIDenoiseV2"

# 屏幕捕获三套后端
strings -n 8 NNScreenCapture.dll | grep -iE "desktop_duplication|Use wgc capture|PrintWindow"
strings -n 8 NNWinrtCapture.dll | grep -iE "GraphicsCaptureItem|BgraToNv12"
```

> 这些命令的输出就是本文档 §1 结论的来源。若 NN 升级，重跑一遍即可确认结论是否仍成立。

---

# 附录 C — 火山 SDK 获取与校验

**文档页**：`https://docs.volcengine.com/docs/real-time-communication/rtc-get-sdk?lang=zh`

**Windows x64 直链**（2026-11-16 可用，54.2 MB）：

```
https://portal.volccdn.com/obj/volcfe/cloud-universal-doc/upload_ea0375d4e0a1dba99e6c4adc082da1b3.zip
```

**Electron 版**（仅用于查 TypeScript 类型，二进制在 postinstall 时才下载）：

```bash
npm pack @volcengine/vertc-electron-sdk    # 3.60.1，包内只有 .d.ts 与下载脚本
```

**解包后自检清单**：

```
include/bytertc_engine.h              ← 存在则 SDK 完整
include/rtc/bytertc_audio_frame.h
lib/x64/VolcEngineRTC.lib             ← 89 KB 左右
bin/x64/VolcEngineRTC.dll             ← 49.9 MB
bin/x64/AUDIO_MODEL/models/common_ainr.model
```

**最小运行集**（打包只需这四样，≈ 66 MB）：

```
VolcEngineRTC.dll (49.9MB) + RTCFFmpeg.dll (7.1MB) + pthreadVC2.dll (67KB) + AUDIO_MODEL/models/ (9.0MB)
```

`effect.dll`（36.5 MB）实测不需要，不要带。

**AppId**：测试用的 AppId **不要写进代码、文档或提交**，从本地环境变量 `RAYSPEAK_VOLC_APPID` 或本地未入库的配置文件读取。
（本仓库的硬约束第 2 条「密码不落地」同理适用于任何凭据。）

---

# 附录 D — 在新目录初始化

> 目标：在新目录重构，同时保持对 NN 与 SDK 参考资源的可达性。

### D.1 复制仓库

```bash
git clone https://github.com/lxraytop/rayspeak.git F:/<新目录>
cd F:/<新目录>
npm install
```

不要在原目录（`F:\ProjectAI\_rs_gh`）直接改，它是干净的上游副本，用来做 diff 参照。

### D.2 引入 SDK 资源（**不进 Git**）

```bash
mkdir -p src-tauri/resources/volc/AUDIO_MODEL
cp /f/ProjectAI/_volc_probe/verify/bin/VolcEngineRTC.dll \
   /f/ProjectAI/_volc_probe/verify/bin/RTCFFmpeg.dll \
   /f/ProjectAI/_volc_probe/verify/bin/pthreadVC2.dll \
   src-tauri/resources/volc/
cp -r /f/ProjectAI/_volc_probe/verify/bin/AUDIO_MODEL/models src-tauri/resources/volc/AUDIO_MODEL/
```

头文件与导入库（编译期用）：

```bash
cp -r /f/ProjectAI/_volc_probe/verify/include src-tauri/volc-sdk/include
cp -r /f/ProjectAI/_volc_probe/verify/lib     src-tauri/volc-sdk/lib
```

`.gitignore` 追加：

```
src-tauri/resources/volc/
src-tauri/volc-sdk/
```

### D.3 抄走探针（建议保留，方便回归）

```bash
mkdir -p tools/volc-probe
cp /f/ProjectAI/_volc_probe/verify/{probe.cc,probe2.cc,probe3.cc,build.bat,RESULT.md} tools/volc-probe/
```

探针是独立 C++ 程序，不依赖仓库，随时能验证「SDK 在本机是否还能出帧、AI 档是否还有效」。

### D.4 文档路径替换

把本文档中出现的 `F:\ProjectAI\_rs_gh` 全部替换为新目录路径（全局替换即可，共 2 处：标题块与附录 A）。
若用 shell 的 `sed` 处理，注意 Windows 路径含反斜杠，建议直接用编辑器替换，避免转义问题。

### D.5 环境变量（每次开新终端都要）

```bash
export PATH="/f/dev/cargo/bin:$PATH"
export RUSTUP_HOME="F:/dev/rustup"
export CARGO_HOME="F:/dev/cargo"
export CMAKE="F:/Program Files (x86)/Microsoft Visual Studio/18/BuildTools/Common7/IDE/CommonExtensions/Microsoft/CMake/CMake/bin/cmake.exe"
export CMAKE_POLICY_VERSION_MINIMUM=3.5
export LIBCLANG_PATH="C:/Users/Lenovo/AppData/Roaming/Python/Python310/site-packages/clang/native"
```

> 注意：S3 删除 `aec-rs-sys` 之后，`CMAKE` 与 `LIBCLANG_PATH` 两个变量就可以不再需要了。
> 但 `libopus` 仍走 CMake，先别急着删。

