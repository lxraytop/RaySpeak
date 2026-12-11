//! # raycapture
//!
//! Windows 屏幕采集 + NVENC 硬件 H.264 编码，输出 Annex-B 码流。
//!
//! 一行代码拿到一帧：
//!
//! ```no_run
//! use raycapture::{CaptureConfig, ScreenEncoder};
//!
//! let mut encoder = ScreenEncoder::new(CaptureConfig::default())?;
//! println!("采集 {}x{}，路径：{}", encoder.width(), encoder.height(), encoder.path().describe());
//!
//! let mut buf = Vec::with_capacity(256 * 1024);
//! loop {
//!     // 超时返回 Ok(None)：DXGI 是变化驱动的，桌面静止时本来就没有新帧。
//!     if let Some(frame) = encoder.next_frame(16, &mut buf)? {
//!         println!("{} 字节，关键帧={}，编码 {:.2}ms", frame.bytes, frame.is_keyframe, frame.encode_ms);
//!         buf.clear();
//!     }
//! }
//! # Ok::<(), raycapture::CaptureError>(())
//! ```
//!
//! ## 整条链路
//!
//! ```text
//! DXGI Desktop Duplication → D3D11 纹理 → [中转] → NVENC 硬编 → H.264 Annex-B
//! ```
//!
//! `[中转]` 有两条路径，运行时自动选择（见 [`bridge::FramePath`]）：
//!
//! - 采集与编码在同一张 GPU 上 → 显存内 `CopyResource`，零 CPU 参与；
//! - 跨适配器（笔记本常见：桌面挂 Intel 核显，NVENC 只认 NVIDIA 独显）→
//!   一次 CPU 往返，1920×1200 实测 1.64 ms/帧。
//!
//! ## 实测性能（i7-13650H + RTX 3060，1920×1200）
//!
//! | 环节 | 耗时 |
//! |---|---|
//! | DXGI 采集 | 变化驱动，动画负载下可达 165fps |
//! | CPU 中转（跨适配器） | 1.64 ms |
//! | NVENC 硬编 | 4.45 ms |
//! | **合计** | **约 6.1 ms/帧，60fps 预算 16.6 ms，余量 2.7 倍** |
//!
//! 对照：openh264 CPU 软编同一分辨率是 58.86 ms/帧（只有 14.7fps），
//! 这就是必须上硬编的量化理由。
//!
//! ## 线程与 COM
//!
//! [`ScreenEncoder`] 内部持有 D3D11 设备与 NVENC 会话，**只能被一个线程独占使用**：
//! 它实现了 `Send`（可以在主线程 `new()`、再移动到采集线程），但没有实现 `Sync`
//! （不能把 `&ScreenEncoder` 交给多个线程并发调用）。内部没有自建线程，也不做任何
//! 跨线程共享，所以这个约束是安全的。
//! 构造时会自动 `CoInitializeEx(MULTITHREADED)`，可以直接在采集线程里 `new()`。

#![cfg(windows)]

pub mod bridge;
pub mod capture;
pub mod error;
pub mod gpu;
pub mod h264;
pub mod nvenc;
pub mod window;

pub use bridge::FramePath;
pub use capture::{DesktopDuplicator, FrameInfo};
pub use error::{CaptureError, Result};
pub use gpu::{AdapterInfo, OutputInfo, Topology};
pub use h264::{find_sps, is_keyframe, parse_sps, split_frames, split_nals, SpsInfo};
pub use nvenc::{Capabilities, EncodedFrame, EncoderConfig, NvencEncoder, Profile};
pub use window::{list_windows, window_process_id, window_size, WindowCapturer, WindowInfo};

use std::sync::atomic::{AtomicU64, Ordering};

/// 采集 + 编码的配置。
#[derive(Debug, Clone)]
pub struct CaptureConfig {
    /// 目标帧率。采集按显示器刷新率交付，由调用方节流到这个值。
    pub fps: u32,
    /// 目标码率（bps）。
    pub bitrate: u32,
    /// 采集哪个输出（显示器）。`None` = 第一个已连接桌面的输出。
    pub output: Option<u32>,
    /// 采集某个窗口（HWND）。给了就**忽略** [`Self::output`]，走 WGC 单窗口采集。
    pub window: Option<isize>,
    /// 编码输出尺寸。`None` = 按采集到的原生尺寸原样编码。
    ///
    /// 给值时采集仍然按显示器原生尺寸抓帧，只在 NVENC 内部缩放到这个尺寸
    /// （不需要额外的缩放纹理，也不会多做一次 CPU 搬运）。**绝不放大**：
    /// 超过采集尺寸的值会被压回采集尺寸。
    pub encode_size: Option<(u32, u32)>,
    /// 关键帧间隔（帧数）。
    pub gop_length: u32,
    pub profile: Profile,
}

impl Default for CaptureConfig {
    fn default() -> Self {
        CaptureConfig {
            fps: 60,
            bitrate: 8_000_000,
            output: None,
            window: None,
            encode_size: None,
            gop_length: 60,
            profile: Profile::Main,
        }
    }
}

/// 一帧的结果。
#[derive(Debug, Clone, Copy)]
pub struct Frame {
    pub is_keyframe: bool,
    pub bytes: usize,
    /// 编码耗时（毫秒）。
    pub encode_ms: f64,
    /// 中转耗时（毫秒）。零拷贝路径接近 0。
    pub transfer_ms: f64,
    /// DXGI 报告的累积帧数。大于 1 说明中间有帧被合并。窗口采集恒为 1。
    pub accumulated_frames: u32,
    /// 累计已编码帧数。
    pub index: u64,
}

/// 采集来源。两条路的产物都是 D3D11 纹理，后面的中转与编码完全共用。
enum Source {
    Desktop(DesktopDuplicator),
    Window(WindowCapturer),
}

impl Source {
    fn acquire(&mut self, timeout_ms: u32) -> Result<Option<(ID3D11Texture2D, FrameInfo)>> {
        match self {
            Source::Desktop(duplicator) => duplicator.acquire(timeout_ms),
            Source::Window(capturer) => capturer.acquire(timeout_ms),
        }
    }

    fn release(&mut self) -> Result<()> {
        match self {
            Source::Desktop(duplicator) => duplicator.release(),
            Source::Window(capturer) => capturer.release(),
        }
    }

    fn width(&self) -> u32 {
        match self {
            Source::Desktop(duplicator) => duplicator.width,
            Source::Window(capturer) => capturer.width,
        }
    }

    fn height(&self) -> u32 {
        match self {
            Source::Desktop(duplicator) => duplicator.height,
            Source::Window(capturer) => capturer.height,
        }
    }
}

/// 屏幕采集 + 硬件编码的一体化流水线。
///
/// **字段顺序就是析构顺序，不能随便改**：编码器会话注册着 `bridge` 的目标纹理，
/// 必须先销毁编码器（注销纹理）再释放纹理与设备。声明成 `source → bridge →
/// encoder` 时纹理会先于编码器释放，NVENC 去注销一张已经释放的纹理直接崩
/// （实测进程退出码 `0xcfffffff`）。热切换画质档位会重建整条链路，所以这条在
/// 真实使用中一定会走到。
pub struct ScreenEncoder {
    encoder: NvencEncoder,
    bridge: bridge::FrameBridge,
    source: Source,
    config: CaptureConfig,
    encode_width: u32,
    encode_height: u32,
    sps: Option<SpsInfo>,
    frames: AtomicU64,
}

impl ScreenEncoder {
    /// 建立整条链路：探测拓扑 → 建两个 D3D11 设备 → 采集（显示器或窗口）→ 开 NVENC 会话。
    pub fn new(config: CaptureConfig) -> Result<Self> {
        unsafe {
            use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
            // 采集线程必须初始化 COM，DXGI 与 WGC 都依赖它。
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }

        let topology = Topology::detect(config.output)?;
        let (src_device, src_ctx) = capture::create_device(&topology.capture_adapter)?;
        let (dst_device, dst_ctx) = capture::create_device(&topology.encode_adapter)?;

        let (source, src_ctx) = match config.window {
            // 窗口采集：帧由 WGC 送到采集侧设备上，中转照旧按适配器拓扑选路径。
            Some(window) => {
                let capturer = WindowCapturer::new(&src_device, window)?;
                (Source::Window(capturer), src_ctx)
            }
            // DuplicateOutput 只能复制**同一个适配器**上的输出，用 NVIDIA 设备去复制
            // Intel 的输出会返回 E_INVALIDARG。
            None => {
                let duplicator = DesktopDuplicator::from_parts(src_device, src_ctx.clone(), &topology)?;
                (Source::Desktop(duplicator), src_ctx)
            }
        };
        let width = source.width();
        let height = source.height();

        let bridge = bridge::FrameBridge::new(
            topology.same_adapter,
            src_ctx,
            &dst_device,
            dst_ctx,
            width,
            height,
        )?;

        // 编码尺寸：默认等于采集尺寸；给了 encode_size 就压到不超过采集尺寸，
        // 并对齐到偶数（H.264 4:2:0 要求宽高都是 2 的倍数）。
        // 显示器尺寸天然是偶数，**窗口尺寸不是**（WGC 给的是窗口实际像素），
        // 所以原生尺寸这条也要对齐，否则奇数宽高会让 NVENC 直接建会话失败。
        let (encode_width, encode_height) = match config.encode_size {
            Some((w, h)) => (
                (w.min(width) & !1).max(16),
                (h.min(height) & !1).max(16),
            ),
            None => ((width & !1).max(16), (height & !1).max(16)),
        };

        let mut encoder = NvencEncoder::new(
            dst_device.as_raw(),
            EncoderConfig {
                width: encode_width,
                height: encode_height,
                input_width: width,
                input_height: height,
                fps: config.fps,
                bitrate: config.bitrate,
                gop_length: config.gop_length,
                profile: config.profile,
            },
        )?;
        encoder.register_texture(bridge.target().as_raw())?;

        Ok(ScreenEncoder {
            source,
            bridge,
            encoder,
            config,
            encode_width,
            encode_height,
            sps: None,
            frames: AtomicU64::new(0),
        })
    }

    pub fn width(&self) -> u32 {
        self.source.width()
    }

    pub fn height(&self) -> u32 {
        self.source.height()
    }

    /// 编码输出尺寸。配置了 [`CaptureConfig::encode_size`] 时会小于采集尺寸。
    pub fn encode_width(&self) -> u32 {
        self.encode_width
    }

    pub fn encode_height(&self) -> u32 {
        self.encode_height
    }

    pub fn path(&self) -> FramePath {
        self.bridge.path()
    }

    pub fn config(&self) -> &CaptureConfig {
        &self.config
    }

    /// 首帧之后才有 SPS。SDP 的 fmtp 必须用这里的真实 `profile-level-id`，
    /// 不要写死——level 会随分辨率变化（1920×1200@60 是 Main@5.0）。
    pub fn sps(&self) -> Option<SpsInfo> {
        self.sps
    }

    pub fn capabilities(&self) -> Result<Capabilities> {
        self.encoder.capabilities()
    }

    /// 驱动支持的最高 NVENC API 版本。
    pub fn driver_version(&self) -> String {
        self.encoder.driver_version()
    }

    /// 抓一帧并编码，码流以 Annex-B 追加到 `out`。
    ///
    /// - `Ok(None)`：超时，画面没有变化。**这不是错误**，两种采集都是变化驱动的。
    /// - `Err(CaptureError::AccessLost)`：桌面分辨率变了 / 切换了显示器 / 锁屏 /
    ///   窗口改了大小，需要丢弃整个 `ScreenEncoder` 并重新 `new()`。
    /// - `Err(CaptureError::SourceEnded)`：被共享的窗口已关闭，采集该停了。
    pub fn next_frame(&mut self, timeout_ms: u32, out: &mut Vec<u8>) -> Result<Option<Frame>> {
        let Some((desktop, info)) = self.source.acquire(timeout_ms)? else {
            return Ok(None);
        };
        let transfer_ms = self.bridge.transfer(&desktop)?;
        self.source.release()?;

        let before = out.len();
        let encoded = self.encoder.encode(out)?;
        if self.sps.is_none() {
            if let Some(sps_nal) = h264::find_sps(&out[before..]) {
                self.sps = h264::parse_sps(sps_nal);
            }
        }

        Ok(Some(Frame {
            is_keyframe: encoded.is_keyframe,
            bytes: encoded.bytes as usize,
            encode_ms: encoded.encode_ms,
            transfer_ms,
            accumulated_frames: info.accumulated_frames,
            index: self.frames.fetch_add(1, Ordering::Relaxed),
        }))
    }

    /// 运行时改码率（多观众时按人数降码率），下一帧强制为 IDR。
    pub fn set_bitrate(&mut self, bitrate: u32) -> Result<()> {
        self.config.bitrate = bitrate;
        self.encoder.reconfigure(bitrate, true)
    }

    /// 强制下一帧为关键帧（新观众接入时用，避免它等满一个 GOP）。
    pub fn force_keyframe(&mut self) -> Result<()> {
        self.encoder.force_keyframe()
    }

    /// 编码器能力（最大分辨率、MB/s 上限等）。
    pub fn encoder_capabilities(&self) -> Result<Capabilities> {
        self.encoder.capabilities()
    }
}

use windows::core::Interface;
use windows::Win32::Graphics::Direct3D11::ID3D11Texture2D;
