# raycapture

Windows 屏幕采集 + NVENC 硬件 H.264 编码，输出 Annex-B 码流。

做这个库的原因是：Windows 上想把屏幕共享做到「原画 60fps」，瓶颈从来不在网络，
而在**像素路径的段数**。常见的 WebView / Electron 方案要走
`WGC → CPU 读回 → JPEG → IPC → JS 解码 → WebRTC 再编码`，
两次有损 + 两次跨进程搬运，30fps 就是天花板。

这个库把整条链路压到 3 段，全程不产生任何中间图像格式：

```text
DXGI Desktop Duplication → D3D11 纹理 → NVENC 硬编 → H.264 Annex-B
```

拿到 Annex-B 码流之后，你可以直接喂给 `webrtc-rs`、写文件、或者推 RTMP。

## 实测性能

i7-13650H + RTX 3060 Laptop，1920×1200 @ 60fps，8 Mbps CBR：

| 环节 | 耗时 |
|---|---|
| NVENC 硬编 | 4.94 ms |
| 跨适配器中转 | 5.91 ms |
| **合计** | **约 10.9 ms/帧**（60fps 预算 16.6 ms） |
| 实测帧率 | **59.4 fps**（595 帧 / 10.02 秒） |
| 输出码率 | 7.95 Mbps |

对照：openh264 CPU 软编同一分辨率是 **58.86 ms/帧**（只有 14.7fps）。
差 13 倍，这就是必须上硬编的量化理由。

## 快速开始

```toml
[dependencies]
raycapture = { path = "crates/raycapture" }   # 或 git 依赖，指向你自己的 fork
```

```rust
use raycapture::{CaptureConfig, ScreenEncoder};

let mut encoder = ScreenEncoder::new(CaptureConfig::default())?;
println!("{}x{} · {}", encoder.width(), encoder.height(), encoder.path().describe());

let mut buf = Vec::with_capacity(256 * 1024);
loop {
    match encoder.next_frame(16, &mut buf)? {
        Some(frame) => {
            // buf 里是完整的一帧 Annex-B 码流
            println!("{} 字节，关键帧={}", frame.bytes, frame.is_keyframe);
            buf.clear();
        }
        None => {
            // 超时：桌面没有变化。DXGI 是变化驱动的，这不是错误。
        }
    }
}
```

先跑探针确认你的机器能用：

```bash
cargo run --release --example probe
```

再抓 10 秒存成文件（用 ffmpeg 或 PotPlayer 打开）：

```bash
cargo run --release --example encode_to_file -- out.h264
```

## 三个必须知道的事

### 1. DXGI 是变化驱动的

屏幕静止时 `AcquireNextFrame` 会一直超时，`next_frame()` 返回 `Ok(None)`。
**这不是性能问题**。测帧率之前先在屏幕上放一段全屏动画或视频，
否则你测到的只是「画面变化频率」。全屏动画负载下本库的采集上限是 165fps
（与显示器刷新率一致）。

反过来这也是好事：静止画面不产生帧，编码器不耗电，带宽自然掉下来。

### 2. 笔记本上采集和编码往往不在同一张 GPU

这是最容易踩的坑。典型笔记本拓扑：

```text
适配器 0: Intel Iris Xe      ← 桌面输出挂在这里
适配器 1: NVIDIA RTX 3060    ← NVENC 只认这张卡，但它没有任何输出
```

后果：
- 用 Intel 设备开 NVENC 会话 → `NVENCSTATUS(1)` = `NO_ENCODE_DEVICE`
- 用 NVIDIA 设备去 `DuplicateOutput` Intel 的输出 → `E_INVALIDARG`
- 跨适配器共享纹理**三种组合全部失败**：
  - `D3D11_RESOURCE_MISC_SHARED_NTHANDLE` 单独用，两个 GPU 上连纹理都建不出来
  - `NTHANDLE | SHARED` 能建纹理，但跨适配器 `OpenSharedResource1` 报参数错误
  - 旧式 `SHARED` 建句柄直接失败

所以跨适配器时每帧必须走一次 CPU：

```text
Intel staging 纹理 → Map 读回 → 按行 memcpy → NVIDIA UpdateSubresource
```

本库会自动判断并在 `encoder.path()` 里告诉你走的是哪条路。
`CopyResource` 必须按行拷贝（`RowPitch` 不保证等于 `width * 4`）。

> 台式机（只有一张 NVIDIA 独显）会走零拷贝路径，全程显存。

### 3. 硬件编码器不是「有显卡就有」

本库只走 **NVENC 直连**（`nvEncodeAPI64.dll`）。以下是实测走不通的路线，别再试了：

- **Media Foundation 硬件 MFT**：枚举到的 H.264 MFT 遍历全部适配器绑定 D3D 设备管理器
  一律返回 `0xC00D6D77`（`MF_E_UNSUPPORTED_D3D_TYPE`），喂不了 D3D11 纹理。
- **`kodecs-nvenc`**：库名写死 `libnvidia-encode.so.1`，只支持 Linux。
- **手写 FFI**：`NV_ENCODE_API_FUNCTION_LIST` 有 60+ 个函数指针，字段顺序极其敏感，
  手工定义会让函数指针错位，调用 `nvEncOpenEncodeSessionEx` 直接崩溃。

NVENC 版本宏也要小心：

```c
NVENCAPI_STRUCT_VERSION(ver) = NVENCAPI_VERSION | (ver << 16) | (0x7 << 28)
```

少了高位的 `0x7 << 28`，`NvEncodeAPICreateInstance` 一律返回 `INVALID_VERSION`。
`mini-nvcodec` 已经把这些算好了，**不要自己拼版本号**。

## API

### `ScreenEncoder`

一体化的采集 + 编码流水线。

| 方法 | 说明 |
|---|---|
| `new(CaptureConfig)` | 探测拓扑 → 建设备 → 复制输出 → 开 NVENC 会话 |
| `next_frame(timeout_ms, &mut buf)` | 抓一帧并编码。`Ok(None)` = 桌面无变化 |
| `set_bitrate(bps)` | 运行时改码率，下一帧强制 IDR |
| `force_keyframe()` | 强制下一帧为关键帧（新观众接入时用） |
| `sps()` | 首帧之后的 SPS 解析结果 |
| `path()` | `ZeroCopy` 或 `CpuBridge` |
| `width()` / `height()` | 采集尺寸（显示器原生） |
| `encode_width()` / `encode_height()` | 编码尺寸；配了 `encode_size` 时更小 |
| `capabilities()` | 最大分辨率、MB/s 上限等 |

### `CaptureConfig`

```rust
CaptureConfig {
    fps: 60,              // 目标帧率，采集按刷新率交付，由调用方节流
    bitrate: 8_000_000,   // 目标码率（bps）
    output: None,         // 采哪个显示器，None = 第一个已连接桌面的
    encode_size: None,    // 编码输出尺寸，None = 按采集尺寸原样编码
    gop_length: 60,       // 关键帧间隔（帧）
    profile: Profile::Main,
}
```

### 降分辨率：交给 NVENC，不要自己缩放

`encode_size` 给一个比采集尺寸小的值时，采集仍然按显示器原生尺寸抓帧，
**缩放在 NVENC 内部完成**：不需要额外的缩放纹理，也不会多做一次 CPU 搬运，
而且跨适配器中转拷的字节数不变、编码反而更快。实测 1920×1200 → 1280×720：

| 环节 | 原画 | 降到 720p |
|---|---|---|
| NVENC 硬编 | 4.94 ms | **2.93 ms** |
| 输出 SPS | 1920×1200 Main@5.0 | 1280×720 Main@3.2 |

所以画质档位可以**热切换**：丢掉旧 `ScreenEncoder` 重建一个，新码流第一个 IDR
自带新的 SPS/PPS，浏览器按带内参数集直接切分辨率，观众端不需要重新协商。
注意宽高必须是偶数，超过采集尺寸的值会被压回采集尺寸（绝不放大）。

### `h264` 模块

Annex-B 码流工具，接 WebRTC 时用得上：

| 函数 | 说明 |
|---|---|
| `find_nals` / `split_nals` | 找出所有 NAL 单元（3 字节与 4 字节起始码都支持） |
| `split_frames` | 把连续码流切成一帧一帧 |
| `parse_sps` | 解析出分辨率、profile、level |
| `is_keyframe` | 是否包含 IDR |

**切帧规则**：SPS(7) / PPS(8) / SEI(6) 属于**后面**那个 VCL NAL(1/5)，不能单独成帧。
只有「当前帧已经出现过 VCL，又遇到新的 VCL」才切分。切错的话首帧会只剩 26 字节的
SPS/PPS，观众端解不出任何画面。

### 错误处理

```rust
match encoder.next_frame(16, &mut buf) {
    Ok(Some(frame)) => { /* 正常 */ }
    Ok(None) => { /* 桌面没变化 */ }
    Err(CaptureError::AccessLost(_)) => {
        // 改了分辨率 / 切换显示器 / 锁屏。整个 ScreenEncoder 都要丢掉重建。
    }
    Err(e) => { /* 其它错误 */ }
}
```

## 接进 WebRTC

`webrtc-rs` 的注入点是 `TrackLocalStaticSample::write_sample()`，它接收
**一帧的完整比特流**（不是 RTP 分片），内部自己做 packetize。

```rust
use webrtc::media_stream::track_local::static_sample::TrackLocalStaticSample;
use rtc::media::Sample;

let sample = Sample {
    data: Bytes::from(frame_bytes),        // 一整帧 Annex-B
    timestamp: Instant::now(),
    duration: Duration::from_micros(1_000_000 / 60),
    packet_timestamp,                      // 每帧 += 90000 / fps
    prev_dropped_packets: 0,
    prev_padding_packets: 0,
};
track.write_sample(ssrc, payload_type, &sample, &[]).await?;
```

两个坑：

1. **SDP 的 fmtp 要用真实 profile-level-id。** 从首帧 SPS 里读
   （`encoder.sps().unwrap().profile_level_id()`），不要写死。
   1920×1200@60 是 `4d4032`（Main@5.0），1080p 是 `4d4028`（Main@4.0）。
   浏览器能正常解 Main@5.0，实测通过。
2. **主机 announce 必须周期性重播。** 只广播一次的话，观众比它晚进房间就永远收不到，
   握手会卡死。

## 编码参数为什么这么选

| 参数 | 值 | 理由 |
|---|---|---|
| 调优 | `LOW_LATENCY` | WebRTC 要的是「立刻能发」 |
| `frameIntervalP` | 1 | 无 B 帧 |
| `zeroReorderDelay` | 1 | 输出顺序即输入顺序，不用重排缓冲 |
| `repeatSPSPPS` | 1 | 每个 IDR 前带 SPS/PPS，观众丢包后能重新起播 |
| `maxNumRefFrames` | 1 | 参考帧越少延迟越低，屏幕内容够用 |
| 预设 | P4 | 画质与速度的平衡点 |
| 码控 | CBR | WebRTC 的拥塞控制按恒定码率建模更准 |

## 帧率节流

DXGI 按**显示器刷新率**交付帧，165Hz 的屏会给 165fps。调用方必须自己节流：

```rust
let frame_interval = Duration::from_micros(1_000_000 / fps as u64);
let mut next = Instant::now();

loop {
    if encoder.next_frame(16, &mut buf)?.is_some() {
        // ... 发送 ...
        next += frame_interval;
        let now = Instant::now();
        if next > now {
            std::thread::sleep(next - now);
        } else {
            next = now; // 落后太多就重新对齐，不要追赶
        }
    }
}
```

## 线程模型

`ScreenEncoder` 持有 D3D11 设备与 NVENC 会话，**只能被一个线程独占使用**。

它实现了 `Send`（可以在线程之间**移动**，比如在主线程 `new()`、再丢给采集线程），
但没有实现 `Sync`（不能把 `&ScreenEncoder` 共享给多个线程并发调用）。
内部没有自建线程，也不做任何跨线程共享，所以这个约束是安全的。
构造时会自动 `CoInitializeEx(MULTITHREADED)`，可以直接在采集线程里 `new()`。

典型用法是：一个专用采集线程跑 `next_frame()`，把 Annex-B 帧通过
`tokio::sync::mpsc`（`blocking_send`）交给异步发送循环。

## 依赖

- [`mini-nvcodec`](https://crates.io/crates/mini-nvcodec) 0.2.1 — NVENC 绑定。
  用 bindgen 对官方 SDK 13.1 头文件做过全量 ABI 校验，自带 12.0→13.1 版本阶梯。
- [`windows`](https://crates.io/crates/windows) 0.62 — DXGI / D3D11。

如果 cargo 拉依赖失败（系统代理没开），在项目里加 `.cargo/config.toml`：

```toml
[http]
proxy = ""
```

## 许可证

MIT OR Apache-2.0
