# 路线图与已知缺口

本文件列出当前实现边界和建议的后续任务。接手时优先处理与真实协议相关、
可验证的问题，不要把“协议做不到”的功能做成假数据。

## 1. 当前确定做不到 / 不伪造

| 项 | 原因 |
| --- | --- |
| 消息历史 | TeamSpeak 3 服务器不提供历史消息接口 |
| 好友系统 / 好友在线状态 | TS 协议没有好友模型 |
| 屏幕共享视频 | TS3 不传输视频，当前仅本地预览 |
| 服务器管理后台 | 受权限限制，访客可用命令很少；无 ServerQuery 登录 |
| 跨服务器 | 客户端只连接单一固定服务器 |
| 消息已读回执 / 输入状态 | 协议不提供 |

这些功能如要做，只能明确标注为本地能力（如本地屏幕预览），不能伪装成服务器同步。

## 2. 高优先级

### 2.1 自动化测试

当前没有测试套件，至少补充纯函数单测：

- `avatar_file_name()`：UID → a-p 文件名（固定向量）
- `parseRayLink()` / `rayInviteLink()`：编码、非法链接、中文频道名
- `utils/tsText`：颜色、粗体、spacer、URL、转义
- `utils/live.toClient/toChannel`：组命名空间、头像 hash 变化时清空 avatarUrl
- 快照去重与消息去重逻辑（建议先抽成纯函数）

Rust 侧可为 `build_snapshot`、`server_info_from_properties`、
`avatar_mime` 增加单测。

### 2.2 头像与离线/历史展示

已完成（`src/utils/localStore.ts`）：

- 头像按 `uid + avatarHash` 持久化到 localStorage（上限 48 条，超出按最久未用淘汰）
- 联系人目录记录昵称/头像 hash/简介/最后所在频道，重启后离线联系人仍有头像与昵称
- 在线状态以当前快照为准在本地判定：快照里的成员为在线，其余为离线，
  私聊对离线成员禁用发送并给出明确提示

仍待补：

- 历史消息没有 `avatarUrl`；可在渲染时按 clientId 动态查表，而不是发送时快照
- 头像缓存目前是 localStorage，条数上限较低；可迁移到 IndexedDB 支持更多联系人

### 2.3 大服务器性能

`applySnapshot()` 会为每个新客户端调用 `clientinfo`。人数多时会瞬时产生大量请求：

- 增加并发上限或队列
- 失败退避，不要每个快照重试
- 头像下载同样限流，仅对可见频道或当前布局加载

### 2.4 资料实时性

简介、平台、版本、频道组只在首次出现或打开资料卡时拉取。
可监听 `notifyclientupdated` 中的相关字段，或对已缓存客户端做低频刷新。

### 2.5 频道目录强制刷新

`refresh_directory` 复用 crate 目录缓存，仅刷新组与 codec quality。
若怀疑错过 `server/channel` 通知，当前没有“强制重拉 channellist”的公开 API。
可在 vendor 中增加安全的目录重建入口，或在刷新时提示用户重连。

### 2.6 语音质量

播放侧（长期保留）：Opus 调优、按人自适应抖动缓冲、单/立体声正确解码、
16 位 packet id 排序/去重、丢包重复帧补偿、起播与 VAD 边界淡入淡出、
混音软限幅。播放只有 WebView 一条路径（解码/抖动缓冲/混音都在
`useVoice.ts`），不要重新引入原生播放：没有播放参考信号，AEC 不收敛，
设备时钟漂移还会周期性欠载。

采集侧已完成重构（分支 `feat/audio-rewrite`，协议见 `TASK-audio-rewrite.md`）：

- 单一 Rust 管线：`audio::{config,gate,encode,stats}` +
  `audio/capture/volc` + `audio/process/{filters,rnnoise,dfn}`。
  采集 → 处理链 → 门控 → Opus 编码 → `Client::send_voice` 全在 Rust 侧，
  `useVoice.ts` 只负责播放。
- 采集只有火山 veRTC 内部采集（`shim/volc_audio.cc` + 延迟加载
  `VolcEngineRTC.dll`）；回调只做 i16→f32 入 ringbuf，20ms 帧拆成 480 样本块。
- 降噪是本地模型：`rnnoise`（`nnnoiseless`，10 ms 前瞻、CPU 极低）与
  `dfn`（`deep-filter-rt` 内嵌 DeepFilterNet3，30 ms 延迟、抑制更强）。
  `setAnsMode` 在只取采集回调、不进房时不出现在帧上（0/3/4 档实测一致），
  进房又会消耗 RTC 时长，因此不用 AINS。
- 浏览器采集（`getUserMedia` + `audio_push_frame`）已整体移除：
  SDK/AppId/设备任一失败时麦克风不可用，设置页诊断卡显示原因。
- 已删除：`cpal` 设备采集、`aec-rs-sys`/SpeexDSP、线性重采样与 ±0.5% 时钟漂移伺服
  （48kHz/单声道由 SDK 负责）。

### 降噪方案评估（2026-11）

| 方案 | 48 kHz 原生 | 离线 | 许可/成本 | 结论 |
|---|---|---|---|---|
| DeepFilterNet3（`deep-filter-rt`） | 是 | 是 | MIT/Apache | 已接入（`dfn`） |
| RNNoise（`nnnoiseless`） | 是 | 是 | BSD-3 | 已接入（默认） |
| GTCRN | 否（16 kHz） | 是 | MIT | 唯一值得后续试验，需重采样 |
| WebRTC APM NS | 内部 16 kHz | 是 | BSD-3 | 稳态噪声可用，瞬态与音乐差 |
| FRCRN / DTLN / NSNet2 / ZipEnhancer | 否（16 kHz） | 是 | 各异 | 重采样损失高频，暂不引入 |
| MossFormer2_SE_48K | 是 | 是 | Apache-2.0 | 15 s 窗、GB 级内存，不适合实时 |
| NVIDIA Maxine / Krisp / Dolby.io | — | 是 | 闭源/GPU/按量 | 无法免费再分发 |
| 火山 AINS / TRTC / Agora / 阿里 DingRTC | — | 需进房/云 | 配额或套餐 | 架构与成本都不合适 |

结论：48 kHz 原生的离线方案只有 RNNoise 与 DeepFilterNet3；大厂没有
「免费可再分发 + 离线 + CPU」的 Windows 降噪 SDK。若要再加一档，
优先评估 GTCRN（MIT，比 RNNoise 强一档），但需要自建 48↔16 kHz 重采样，
且音乐模式仍应直通。

仍待做（按收益排序）：

- **S0 基线未录制**：重构前后的录音对比需要用户硬件参与，
  仓库里没有基线 WAV；`--mic-diag` 目前只能产出重构后的样本。
- **真机听感验收**：RNNoise / DFN 开/关、键盘与风扇噪声、30 ms 延迟手感。
  数值自检证明不了听感。
- **延迟/CPU 实测**：P95 端到端延迟与采集线程 CPU 尚未在真机测量
  （DFN 的 30 ms 与 ~2.5% 单核来自上游基准，需本地复核）。
- **打包后资源路径**：NSIS 安装包的 `resources/volc` 定位已按 Tauri
  resource dir 实现，但未在安装版本上验证。
- **降噪参数**：已暴露干湿比、DFN 最大衰减与后置滤波开关；后置滤波强度
  （`post_filter_beta`，当前固定 0.02）尚未暴露，若听感需要可再加。
- **安装包体积**：内嵌 DFN 模型与 tract 使 NSIS 从 37 MiB 增至 49 MiB；
  若在意体积，可评估 `[profile.release] strip` / LTO。
- **弱网**：按丢包率动态调码率与 FEC；音乐模式更高码率立体声。
- **兼容性**：解码 Speex/CELT（codec 0–3），覆盖使用旧编码的成员。
- **采集兜底**：是否在 SDK 不可用时提供「无麦克风也可听」之外的能力
  （例如提示重装 SDK），目前只做错误提示。

## 3. 中优先级

- **消息体验**：时间分组、复制多条、链接跳转、未读定位、发送失败重试 UI
- **文件面板**：上传/下载进度、取消、失败重试、拖拽上传
  （房间头部的「共享 / 文件」入口当前暂时隐藏，逻辑与命令均保留，恢复时只需放回按钮）
- **头像设置体验**：上传进度、大小/格式提示、裁剪预览、权限不足的明确文案
- **设备管理**：设备热插拔、输出设备切换、PTT 按键冲突检测
- **设置导入/导出**：主题、快捷键、屏蔽名单；身份文件已有导出
- **错误分类**：把服务器错误 ID 映射为用户可理解文案，区分权限/网络/协议错误
- **无障碍与键盘操作**：频道树、成员卡、右键菜单的完整键盘导航
- **国际化**：当前文案为中文，可抽 i18n 资源

## 4. 工程化

- 增加 GitHub Actions：`npm ci` + `typecheck` + `cargo check` + `vite build`
- 发布流程：版本号三处同步、打 tag、上传 NSIS 安装包
- 依赖升级：tsclient-rs vendor 补丁需要按 `docs/PROTOCOL.md` 重新应用
- `App.tsx` 体量较大，建议按领域拆 hooks：
  `useConnection`、`useDirectory`、`useMessages`、`useDeepLink`、`useAvatars`
- 为协议命令建立统一错误类型，避免 `String` 到处透传

## 4.5 屏幕共享

- Piik 房间路径的后续移植：把原生 WGC 采集通过 getDisplayMedia shim 接给 Piik 页面；
  逐步把 Piik 的 WebRTC/SFU 模块并入 RaySpeak（当前是独立窗口内嵌）
- Piik 房间的双机验收（自建站点、跨 NAT、SFU 兜底、房间号/邀请链接）
- **旧版 EasyTier 路径**：
  - 双机 + 真实服务器的完整验收（UAC、防火墙、跨 NAT 中继、长时间稳定性）
  - 多人观看的中转树（当前每个观众都由共享者单独上传；可参考 MCTier 的
    `buildRelayTopology`：owner 两个子节点、每个中转一个子节点）
  - 系统音频的剩余工作：单应用回环（按进程包含而非排除）、设备切换时重建会话、
    以及不支持进程回环的旧系统上的兼容方案（当前降级为无声画面）
  - 虚拟 IP 冲突检测与一键换 IP；PIN 不一致时的可读提示
  - 跨频道房间码（当前只能按频道派生 + 手动虚拟 IP）
  - 自编译去 Npcap 的 EasyTier（规避 `Packet.dll` 再分发条款）
  - 采集改为 GPU 缩放/硬件编码，降低 4K 高帧率的 CPU 占用

## 5. 低优先级 / 设计向

- 成员列表虚拟滚动（大频道）
- 频道拖拽排序（需写 `channeledit channel_order` predecessor）
- 频道权限/组管理 UI（先确认当前身份权限）
- 消息中的 `[url]...[/url]` 更细粒度渲染
- 深链支持 `ray://join/<id>` 以外的动作前，先补协议白名单与安全校验

## 6. 验收要求

任何新功能提交前至少满足：

1. `npm run typecheck` 通过
2. `cargo check` 通过
3. `npm run app:build` 成功
4. 真实窗口手工验证主路径和失败路径
5. 不泄露服务器地址/密码/解析后主机
6. 不修改真实用户资料用于测试（头像等使用一次性身份）
7. 更新对应文档（AGENTS / ARCHITECTURE / PROTOCOL）
