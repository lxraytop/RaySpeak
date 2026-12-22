# 打包与构建

本文档说明如何在 Windows 上构建、打包 RaySpeak（Tauri 2 + React + Rust），
以及本机工具链、常见报错与验证清单。

---

## 1. 最快的路径

```bash
# 仓库根目录
npm install
npm run app:build
```

产物：

| 文件 | 说明 |
| --- | --- |
| `src-tauri/target/release/rayspeak.exe` | 绿色可执行文件 |
| `src-tauri/target/release/bundle/nsis/RaySpeak_0.3.0_x64-setup.exe` | 安装包（NSIS，currentUser） |

> `app:build` 会先执行 `vite build` 生成 `dist/`，再编译 Rust 并调用 NSIS。
> 不要直接 `npx tauri build`：它会绕过 `scripts/tauri-run.mjs`，导致 CMake、
> `cl.exe`/`rc.exe` 的 PATH 缺失。

---

## 2. 环境要求

### 2.1 必需

- Windows 10/11 x64
- Node.js 20+、npm 10+
- Rust 1.77.2+（stable，MSVC toolchain）
- Visual Studio Build Tools（勾选「使用 C++ 的桌面开发」）
  - 自带 MSVC、Windows SDK、CMake
- WebView2 Runtime（Win10/11 通常已自带）

### 2.2 构建期额外依赖

构建期只需要 **libopus**（`audiopus_sys`，CMake）与 MSVC C++ 编译器：

- libopus 由 CMake 静态编译进 exe。
- 音频采集层（0.4 起）用火山 veRTC：`shim/volc_audio.cc` 由 `cc` 编译，
  链接期 `/DELAYLOAD:VolcEngineRTC.dll`，运行期从 `resources/volc` 加载。
- **不再需要 SpeexDSP / `aec-rs-sys` / `libclang`**（已删除）。
- `tauri-run.mjs` 会把 BuildTools 的 `cl.exe` 与 Windows SDK 的 `rc.exe`
  补进 `PATH`；直接 cargo 构建时若报 `RC.EXE`/找不到 `cl.exe`，手动补两段路径即可。

火山 SDK（可选，缺失时应用可构建但麦克风不可用）首次构建前执行：

```bash
npm run volc:fetch                  # 默认从 ../_volc_probe/verify 复制
npm run volc:fetch -- --download    # 或从官方直链下载
```

体积约 67 MB：`VolcEngineRTC.dll` / `RTCFFmpeg.dll` / `openh264-4.dll` /
`pthreadVC2.dll` / `AUDIO_MODEL/models/`。**不要带 `effect.dll`**（36 MB，未使用）。
AppId 只从 `RAYSPEAK_VOLC_APPID` 或 `src-tauri/resources/volc/appid.txt` 读取。

### 2.3 本机（当前开发机）路径

Rust 工具链不在 C 盘，直接运行 cargo 前需要设置：

```bash
export PATH="/f/dev/cargo/bin:$PATH"
export RUSTUP_HOME="F:/dev/rustup"
export CARGO_HOME="F:/dev/cargo"

# 仅为直接运行 cargo 时需要；npm run app:* 会自动处理
export CMAKE="F:/Program Files (x86)/Microsoft Visual Studio/18/BuildTools/Common7/IDE/CommonExtensions/Microsoft/CMake/CMake/bin/cmake.exe"
export CMAKE_POLICY_VERSION_MINIMUM=3.5
export PATH="C:/Program Files (x86)/Windows Kits/10/bin/10.0.26100.0/x64:/f/Program Files (x86)/Microsoft Visual Studio/18/BuildTools/VC/Tools/MSVC/14.50.35717/bin/HostX64/x64:$PATH"
```

---

## 3. 常用命令

```bash
# 浏览器演示模式（不连服务器，使用 mock 数据）
npm run dev

# Tauri 开发窗口（连接真实服务器）
npm run app:dev

# TypeScript 检查（改前端必跑）
npm run typecheck

# 只检查 Rust
cd src-tauri && cargo check

# Rust 单元测试（含语音抖动缓冲回归）
cd src-tauri && cargo test --lib

# 生产构建 + NSIS 安装包
npm run app:build

# 只编译 exe，不生成安装包
npm run app:build -- --no-bundle
```

`app:dev` / `app:build` 由 `scripts/tauri-run.mjs` 包装，负责：

1. 用 `vswhere` 找到 Visual Studio Build Tools 自带的 CMake；
2. 设置 `CMAKE` 与 `CMAKE_POLICY_VERSION_MINIMUM=3.5`；
3. 把 MSVC 的 `cl.exe` 与 Windows SDK 的 `rc.exe` 目录补进 `PATH`；
4. 以仓库根目录为 cwd 启动 Tauri CLI。

---

## 4. 构建流程

```
npm run app:build
  ├─ vite build                  → dist/
  ├─ cargo build --release       → src-tauri/target/release/rayspeak.exe
  │    ├─ audiopus_sys (CMake)   → 静态 libopus
  │    └─ cc + volc shim         → 链接 VolcEngineRTC.lib（延迟加载）
  └─ tauri-bundler + makensis    → bundle/nsis/RaySpeak_0.3.0_x64-setup.exe
```

安装包特性：

- NSIS，`installMode: currentUser`，默认装到用户目录，不需要管理员权限；
- 应用标识 `gg.rayspeak.app`；
- 注册 `ray://` 深链；
- `tauri-plugin-single-instance`：重复启动会把参数/深链转给已运行实例；
- 未做代码签名，首次运行可能出现 SmartScreen 提示。

---

## 5. 版本号

改版本时需要同步这些位置，保持一致：

- `package.json` → `version`
- `package-lock.json` → 根 `version` 与 `packages[""].version`
- `src-tauri/tauri.conf.json` → `version`
- `src-tauri/Cargo.toml` → `[package] version`
- `src-tauri/Cargo.lock` → `name = "rayspeak"` 的 `version`
- `installer/Cargo.toml`、`installer/tauri.conf.json`、`installer/Cargo.lock` → 安装器版本
- `src/components/SettingsPage.tsx` → 设置页 `appInfo?.version` 兜底值与 `AGENTS.md` 的当前版本

安装包文件名由 `tauri.conf.json` 的 `version` 决定；改完重新执行 `npm run app:build`。

---

## 6. 常见问题

### 6.1 `failed to remove file ... rayspeak.exe`（os error 5）

正在运行的 RaySpeak 锁住了 release exe。二选一：

- 关闭正在运行的 RaySpeak（包括旧测试实例）；
- 或把旧 exe 改名后重新构建：

  ```bash
  cd src-tauri/target/release
  mv rayspeak.exe rayspeak.exe.locked-$(date +%s)
  cd /f/ProjectAI/RaySpeak1
  npm run app:build
  ```

### 6.2 `CMake not found` / `cmake_minimum_required` 报错

- 确认安装了 Visual Studio Build Tools 的 C++ 工作负载；
- 通过 npm 脚本构建，不要绕过 `scripts/tauri-run.mjs`；
- Opus 1.3 的 CMakeLists 仍声明 3.1，必须保留
  `CMAKE_POLICY_VERSION_MINIMUM=3.5`。

### 6.3 火山 shim 编译失败

先确认 `npm run volc:fetch` 已生成 `src-tauri/volc-sdk/include` 与
`lib/x64/VolcEngineRTC.lib`。如果报找不到 `<cstdint>` 或 `delayimp.lib`，
说明构建脚本没找到 MSVC：在 `PATH` 里补上
`.../VC/Tools/MSVC/<ver>/bin/HostX64/x64` 与
`C:/Program Files (x86)/Windows Kits/10/bin/<ver>/x64`。
`shim/volc_audio.cc` 必须带 `/utf-8` 编译，否则中文注释会吞掉换行。

### 6.4 首次构建很慢

Rust release 首次构建需要编译 Tauri、libopus 与 volc shim，通常 5–15 分钟；
增量构建约 1 分钟。不要为了“快”删除 `src-tauri/target/`，除非遇到链接缓存问题。

### 6.5 安装包装完打不开 / 黑屏

- 确认系统有 WebView2 Runtime；
- 查看应用数据目录 `<安装目录>\data`（身份、安装配置、WebView2 设置都在这里；
  设置页「打开数据目录」可直接打开）；安装目录不可写时退回 `%APPDATA%\gg.rayspeak.app`；
- 用 `npm run app:dev` 对比是否是打包资源缺失。

### 6.6 音频问题怎么取证

先跑诊断把数据拿到手，不要只描述「听着不对」。自检命令都在任意空目录执行，
报告写到当前目录（不会连接服务器，也不会泄露地址）：

```bash
rayspeak.exe --mic-scan     # 逐个输入设备打开，报告 hasSignal / RMS
rayspeak.exe --mic-diag 8   # 默认麦克风录 8 秒，输出 WAV + 指标
```

播放侧不再有独立的自检入口：播放统一在 WebView2（Chromium + WebCodecs），
设备是否可用用设置页的「测试扬声器」三段音确认即可。

Rust DSP 可以离线验收，不需要任何音频设备：

```bash
cd src-tauri && cargo test --lib           # 门控/高通/噪声门/限幅 + 屏幕共享
```

采集可用性单独排查（不需要连服务器）：

```bash
rayspeak.exe --audio-status  # compiled / dllLoaded / appId / error
```

判断「电流声」来源时用麦克风诊断（会录 WAV，需现场说话）：

```bash
rayspeak.exe --mic-diag 8
```

产出 `mic-diag-raw.wav`（设备原始）、`mic-diag-processed.wav`（过一遍真实 DSP）、
`mic-diag.json`。解读方式：

| 指标 | 含义 | 处理方向 |
| --- | --- | --- |
| `humRatio` 高、`humFreq` 50/60 | 工频哼声 | 换 USB 口/接地/屏蔽线，与软件无关 |
| `highBandRatio` 高、`floorDbfs` > −55 | 宽带嘶声 | 降麦克风增益，再开降噪 |
| `clickBoundaryHits` 占多数 | 断点落在 10ms 帧网格 | 采集链路丢帧，属于代码问题 |
| `clippedSamples` > 0 | 削波 | 下调输入增益 |
| 中位数 < −70 dBFS | 几乎没有持续输入 | 麦克风被静音/禁用或设备选错 |

不确定是哪个设备的问题时先扫描所有输入设备：

```bash
rayspeak.exe --mic-scan
```

每个设备录 1.2 秒，输出 `hasSignal` 与 RMS；`working` 数组里是可以用的设备名。

对比「自听听到的」时，注意选**物理**耳机/扬声器而不是 FxSound 等虚拟增强设备。

---

## 7. 提交前检查

```bash
npm run typecheck
cd src-tauri && cargo test --lib && cargo check
cd .. && npm run app:build
```

确认：

- 界面、错误提示、日志、toast、深链中没有真实服务器地址或解析后的主机；
- 没有提交 `node_modules/`、`dist/`、`src-tauri/target/`、`.shots/`、
  临时 CDP 脚本、测试截图或 `ws` 临时依赖；
- 涉及协议行为时更新 `docs/PROTOCOL.md`；
- 涉及状态流/音频架构时更新 `docs/ARCHITECTURE.md`；
- 涉及构建步骤时更新本文档与 `docs/DEVELOPMENT.md`。

---

## 8. 相关文档

- [AGENTS.md](../AGENTS.md) — 硬约束与常见陷阱
- [DEVELOPMENT.md](DEVELOPMENT.md) — 调试、维护与工具链细节
- [ARCHITECTURE.md](ARCHITECTURE.md) — 模块与音频管线
- [CHANGELOG.md](CHANGELOG.md) — 变更记录

---

## 9. 自研安装器（单文件，自解压）

除了 NSIS，另有一套自研安装器外壳：现代化向导 UI，配置项安装后真正生效。
**对外交付优先使用这套单文件美化安装器**，只跑 `npm run app:build` 得到的是 NSIS 包，不带向导服务器配置。

```bash
npm run app:build          # 先产出 src-tauri/target/release/rayspeak.exe
npm run installer:build    # 编译外壳 + 追加 payload，产出单文件安装包
```

产物：`dist-installer/RaySpeak-Setup-<版本>.exe`（约 60 MB，单文件、免管理员）。

### 9.1 结构

| 位置 | 说明 |
| --- | --- |
| `installer/src/payload.rs` | 读自身 exe 尾部的归档，流式解压并报进度 |
| `installer/src/install.rs` | 安装/卸载动作：解压、写配置、快捷方式、注册表 |
| `installer/ui/` | 纯静态 HTML/CSS/JS（`withGlobalTauri`，无打包步骤） |
| `scripts/build-installer.mjs` | 编译外壳并把 payload 追加到尾部 |

文件布局：`[PE][数据块…][索引 JSON][索引长度 u32 LE][魔数 RSPKPY01]`。
索引里的 `base` 是 PE 长度，卸载器就是把前 `base` 个字节拷进安装目录。

### 9.2 行为

- 默认装到 `%LOCALAPPDATA%\Programs\RaySpeak`，可改路径；桌面/开始菜单快捷方式、开机自启可选。
- 写入 `HKCU\...\Uninstall\RaySpeak`（应用和功能里可卸载）与 `HKCU\...\Run`（自启）。
- 安装目录里生成 `Uninstall RaySpeak.exe --uninstall`：移除快捷方式、注册表、安装目录，
  可选保留用户数据（默认保留 `data` 子目录：身份、安装配置、WebView2 设置）。
- 向导里的应用配置写进 `<安装目录>\data\install.json`（与主程序的数据目录一致，不碰 C 盘）。
- 升级时会读取旧安装的 `<安装目录>\data\install.json` 里的 `server` 并预填向导的服务器地址，
  用户不改就沿用原来的私有部署地址，不会在升级时被内置默认地址覆盖。
- 安装器自己的 WebView2 缓存放 `%TEMP%\rayspeak-setup-webview`，启动时清残留、退出时删除，
  不会在 `%LOCALAPPDATA%` 留 30+ MB 的 `gg.rayspeak.installer` 目录。

### 9.3 App 侧如何生效

- Rust：`get_install_config` 命令读 `install.json`；`server` 字段会覆盖内置的 `SERVER_ADDR`
  （私有部署用），其余字段只作为默认值。
- 前端：`src/installConfig.ts` 在启动时按「配置指纹」套用一次（昵称、降噪、输入模式、音量、
  共享画质与信令端口），指纹不变不会重复套用，用户在设置页改过的值不会被覆盖。

> payload 里的 `rayspeak.exe` 必须是最新 release 构建：改了 App 代码后要重新
> `npm run app:build`（或 `cargo build --release`）再 `npm run installer:build`。
