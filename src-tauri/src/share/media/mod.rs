//! Rust 媒体主机：DXGI 采集 + NVENC 硬编 + webrtc-rs 发送。
//!
//! ## 为什么把媒体面搬进 Rust
//!
//! WebView2 的 `getDisplayMedia` 路线受限于浏览器自己的编码器：拿不到 NVENC，
//! 高分辨率下会掉帧或被降分辨率。搬到 Rust 后整条链路是：
//!
//! ```text
//! DXGI Desktop Duplication → D3D11 纹理 → [中转] → NVENC 硬编 → webrtc-rs → 浏览器
//! ```
//!
//! 采集与编码细节在 [`raycapture`]，这里只负责：会话生命周期、观众管理、
//! 码率按观众数自适应、画质档位热切换、系统声音、以及把状态暴露给前端。
//!
//! ## 分工
//!
//! 前端 `host.ts` 仍然负责角色状态机（谁在共享、准入、announce 重播、暂停恢复），
//! 媒体面通过 `share_media_*` 命令驱动。这样断线重连时不会出现两份状态对不上。
//!
//! ## 画质档位为什么能热切换
//!
//! 码率走 NVENC 运行时重配；分辨率靠 NVENC **内部缩放**（采集仍然按原生尺寸抓帧，
//! 只在编码段降尺寸，实测 1920×1200 → 1280×720 输出 SPS 正确、编码还更快）；
//! 帧率只是采集线程的节流间隔。这三样都不需要动 WebRTC 连接：
//! 改分辨率时重建编码器，新码流第一个 IDR 自带新的 SPS/PPS，浏览器按带内参数集
//! 直接切分辨率，观众端无感。

pub mod peer;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{broadcast, oneshot};

use raycapture::{CaptureConfig, Profile, ScreenEncoder};

use super::audio::{AudioSession, AudioTarget};
use super::error;
use peer::{AudioPayload, FramePayload, SharedCounters, Viewer, ViewerState};

/// 帧广播缓冲。观众跟不上时丢旧帧而不是阻塞采集线程。
const FRAME_CHANNEL_CAPACITY: usize = 8;
/// 音频广播缓冲。20ms 一帧，16 帧 ≈ 320ms。
const AUDIO_CHANNEL_CAPACITY: usize = 16;
/// 编码参数（SPS）最多等这么久。桌面完全静止时 DXGI 不出帧。
const FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(4);
/// 默认上行总预算（bps）。多观众时按人数平分。
const DEFAULT_UPLINK_CAP: u32 = 24_000_000;
/// 无论几个观众，单路码率不低于这个值，否则文字会糊。
const MIN_BITRATE: u32 = 2_000_000;
/// 采集链路重建失败后的重试间隔。
const REBUILD_RETRY: Duration = Duration::from_millis(600);
/// 采集链路最多连续重建几次。
const MAX_REBUILD_ATTEMPTS: u32 = 5;

/// 启动参数。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaStartOptions {
    #[serde(default, deserialize_with = "de_u32")]
    pub fps: Option<u32>,
    /// 单个观众的目标码率（bps）。
    #[serde(default, deserialize_with = "de_u32")]
    pub bitrate: Option<u32>,
    /// 采集哪个显示器，`None` = 第一个已连接桌面的。
    #[serde(default, deserialize_with = "de_u32")]
    pub output: Option<u32>,
    /// 采集某个窗口（HWND，十进制字符串）。给了就忽略 `output`。
    ///
    /// 用字符串而不是数字：HWND 在 64 位上是指针宽度，JSON 数字过不了 JS 的 2^53。
    pub window: Option<String>,
    /// 目标短边（像素）。`0` / `None` = 原画，不缩放。
    #[serde(default, deserialize_with = "de_u32")]
    pub resolution: Option<u32>,
    /// 是否带系统声音。
    pub audio: Option<bool>,
    /// 上行总预算（bps），多观众时按人数平分。
    #[serde(default, deserialize_with = "de_u32")]
    pub uplink_cap: Option<u32>,
    pub ice_servers: Option<Vec<IceServerInput>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaReconfigureOptions {
    #[serde(default, deserialize_with = "de_u32")]
    pub fps: Option<u32>,
    #[serde(default, deserialize_with = "de_u32")]
    pub bitrate: Option<u32>,
    /// 目标短边（像素）。`0` = 原画。
    #[serde(default, deserialize_with = "de_u32")]
    pub resolution: Option<u32>,
    /// 换一块显示器采集。
    #[serde(default, deserialize_with = "de_u32")]
    pub output: Option<u32>,
    /// 换成某个窗口采集（HWND，十进制字符串）。给了就忽略 `output`。
    pub window: Option<String>,
}

/// 浮点 → `u32`：四舍五入，夹在范围内；非有限值或越界返回 `None`。
fn round_u32(value: f64) -> Option<u32> {
    let rounded = value.round();
    (rounded.is_finite() && rounded >= 0.0 && rounded <= u32::MAX as f64).then_some(rounded as u32)
}

/// 容忍浮点的 `Option<u32>`。
///
/// 前端的码率是算出来的，JS 的浮点乘法会给出 `10321343.999999998` 这种值。
/// serde 默认对 `u32` 直接报 `invalid type: floating point …, expected u32`，
/// 整个命令因此失败、界面只显示一句没头没尾的 `capture/failed`
/// （窗口尺寸不是标准分辨率时必现，标准分辨率恰好整除才没暴露）。
///
/// 这里统一四舍五入并夹到 `u32` 范围：宁可取整，也不能让一个 1e-9 的误差
/// 把整条媒体链路判成启动失败。
fn de_u32<'de, D>(deserializer: D) -> Result<Option<u32>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::de::Error as _;
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    let Some(value) = value else {
        return Ok(None);
    };
    let parsed = match value {
        serde_json::Value::Number(number) => number.as_f64(),
        // 字符串数字也接受：某些前端路径会把数字序列化成字符串。
        serde_json::Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    };
    let parsed = parsed.ok_or_else(|| D::Error::custom("需要数字"))?;
    round_u32(parsed).map(Some).ok_or_else(|| {
        D::Error::custom(format!("数值超出 u32 范围：{parsed}"))
    })
}

/// 解析前端传来的 HWND 字符串。
fn parse_window(raw: &str) -> Result<isize, String> {
    let value = raw.trim();
    let parsed = if let Some(hex) = value.strip_prefix("0x") {
        isize::from_str_radix(hex, 16)
    } else {
        value.parse::<isize>()
    };
    parsed.map_err(|_| error::code("media", "bad-window", format!("窗口句柄无效：{raw}")))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IceServerInput {
    pub urls: Vec<String>,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub credential: String,
}

/// 媒体链路信息（启动成功后返回给前端）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    /// 采集尺寸（显示器原生尺寸，或窗口尺寸）。
    pub width: u32,
    pub height: u32,
    /// 编码尺寸。选了降分辨率档位时小于采集尺寸。
    pub encode_width: u32,
    pub encode_height: u32,
    pub fps: u32,
    pub bitrate: u32,
    /// `zero-copy` 或 `cpu-bridge`。
    pub path: String,
    pub path_desc: String,
    /// SDP fmtp 用的真实 profile-level-id。
    pub profile_level_id: String,
    pub profile: String,
    pub level: String,
    pub driver_version: String,
    /// 是否带系统声音。
    pub has_audio: bool,
    /// `monitor` 或 `window`。
    pub source_kind: String,
}

/// 一个可采集的显示器。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputDto {
    pub index: u32,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub attached_to_desktop: bool,
    pub adapter_index: u32,
}

/// 一个可采集的窗口。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowDto {
    /// HWND，十进制字符串（见 [`MediaStartOptions::window`]）。
    pub hwnd: String,
    pub title: String,
    pub process_id: u32,
    pub process_name: String,
    pub width: u32,
    pub height: u32,
}

/// 单个观众的报告。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewerReport {
    pub id: String,
    pub state: ViewerState,
    pub frames_sent: u64,
    pub bytes_sent: u64,
    pub audio_packets_sent: u64,
    /// 该观众实际码率（Mbps）。
    pub bitrate_mbps: f64,
}

/// 媒体统计。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaStats {
    pub running: bool,
    pub info: Option<MediaInfo>,
    pub capture: peer::SharedSnapshot,
    pub viewers: Vec<ViewerReport>,
    /// 按当前观众数算出来的单路码率。
    pub effective_bitrate: u32,
    pub base_bitrate: u32,
    pub uplink_cap: u32,
}

/// 采集线程当前应该用的参数。改动通过 [`Session::generation`] 通知采集线程。
#[derive(Debug, Clone, PartialEq, Eq)]
struct CaptureParams {
    fps: u32,
    bitrate: u32,
    /// 目标短边；`0` = 原画。
    resolution: u32,
    output: Option<u32>,
    /// 采集某个窗口；`None` = 采集显示器。
    window: Option<isize>,
}

impl CaptureParams {
    fn source_kind(&self) -> &'static str {
        if self.window.is_some() {
            "window"
        } else {
            "monitor"
        }
    }

    /// 声音跟谁走：窗口 = 只抓该窗口所属进程，全屏 = 除 RaySpeak 外的全部桌面声音。
    fn audio_target(&self) -> AudioTarget {
        match self.window.and_then(raycapture::window_process_id) {
            Some(pid) => AudioTarget::Process(pid),
            None => AudioTarget::ExcludeSelf,
        }
    }
}

struct Session {
    /// 采集线程重建链路后会改它（分辨率档位变了）。
    info: Arc<Mutex<MediaInfo>>,
    /// 新观众建连接时用的 fmtp，同样跟着重建更新。
    fmtp: Arc<Mutex<String>>,
    fps: Arc<AtomicU32>,
    frames: broadcast::Sender<FramePayload>,
    audio: Option<broadcast::Sender<AudioPayload>>,
    audio_session: Mutex<Option<Arc<AudioSession>>>,
    audio_stop: Mutex<Option<oneshot::Sender<()>>>,
    stop: Mutex<Option<oneshot::Sender<()>>>,
    counters: Arc<SharedCounters>,
    started: Instant,
    viewers: Mutex<HashMap<String, Arc<Viewer>>>,
    /// 每个观众已发送的字节数快照，用来算单个观众的码率。
    viewer_cursor: Mutex<HashMap<String, (u64, Instant)>>,
    ice_servers: Vec<rtc::peer_connection::configuration::RTCIceServer>,
    params: Arc<Mutex<CaptureParams>>,
    /// 每次改参数 +1，采集线程看到变化就按需重建编码器。
    generation: Arc<AtomicU64>,
    /// 建观众连接全程串行。
    ///
    /// announce 周期重播会让同一观众连发两次 hello，两次 `share_media_offer`
    /// 并发进来时都会通过「已在观看」检查，然后后建的连接把先建的顶掉——
    /// 观众回的 answer 落到被关闭的旧连接上，ICE 永远连不上（实测复现）。
    offer_lock: tokio::sync::Mutex<()>,
    uplink_cap: u32,
    /// 采集线程读它决定要不要重配编码器。
    desired_bitrate: Arc<AtomicU32>,
    paused: Arc<AtomicBool>,
    keyframe: Arc<AtomicBool>,
    stream_id: String,
}

impl Session {
    /// 按观众数算单路码率：P2P 下每个观众都要发一份，所以总上行 = 人数 × 单路。
    fn effective_bitrate(&self) -> u32 {
        let count = self.viewers.lock().unwrap().len().max(1) as u32;
        let share = self.uplink_cap / count;
        let base = self.params.lock().unwrap().bitrate;
        base.min(share).max(MIN_BITRATE)
    }

    fn refresh_bitrate(&self) {
        let next = self.effective_bitrate();
        self.desired_bitrate.store(next, Ordering::Relaxed);
    }

    fn stats(&self) -> MediaStats {
        let counters = self.counters.snapshot(self.started.elapsed());
        let mut cursor = self.viewer_cursor.lock().unwrap();
        let viewers = self
            .viewers
            .lock()
            .unwrap()
            .iter()
            .map(|(id, viewer)| {
                let stats = viewer.stats.lock().unwrap().clone();
                let now = Instant::now();
                let entry = cursor.entry(id.clone()).or_insert((stats.bytes_sent, now));
                let dt = now.duration_since(entry.1).as_secs_f64();
                let bitrate_mbps = if dt >= 0.5 {
                    let delta = stats.bytes_sent.saturating_sub(entry.0);
                    *entry = (stats.bytes_sent, now);
                    delta as f64 * 8.0 / dt / 1e6
                } else {
                    0.0
                };
                ViewerReport {
                    id: id.clone(),
                    state: stats.state.unwrap_or(ViewerState::Connecting),
                    frames_sent: stats.frames_sent,
                    bytes_sent: stats.bytes_sent,
                    audio_packets_sent: stats.audio_packets_sent,
                    bitrate_mbps,
                }
            })
            .collect();
        MediaStats {
            running: true,
            info: Some(self.info.lock().unwrap().clone()),
            capture: counters,
            viewers,
            effective_bitrate: self.effective_bitrate(),
            base_bitrate: self.params.lock().unwrap().bitrate,
            uplink_cap: self.uplink_cap,
        }
    }
}

pub struct MediaHost {
    app: AppHandle,
    session: Mutex<Option<Arc<Session>>>,
}

impl MediaHost {
    pub fn new(app: AppHandle) -> Self {
        Self {
            app,
            session: Mutex::new(None),
        }
    }

    fn log(&self, line: impl Into<String>) {
        if let Some(share) = self.app.try_state::<Arc<super::ShareManager>>() {
            share.log(line);
        } else {
            let _ = self.app.emit("ts://share-log", line.into());
        }
    }

    fn session(&self) -> Option<Arc<Session>> {
        self.session.lock().unwrap().clone()
    }
}

/// 由分辨率与帧率推 H.264 level（桌面静止拿不到 SPS 时的兜底）。
///
/// 1920×1200@60 = 9000 MB/帧 × 60 = 540000 MB/s → Level 5.0。
fn level_for(width: u32, height: u32, fps: u32) -> u8 {
    let mbs = width.div_ceil(16) * height.div_ceil(16);
    let per_sec = mbs * fps.max(1);
    match per_sec {
        0..=108_000 => 31,
        108_001..=245_760 => 40,
        245_761..=522_240 => 42,
        522_241..=589_824 => 50,
        589_825..=983_040 => 51,
        _ => 52,
    }
}

/// 目标短边 → 编码尺寸。`resolution == 0` 表示原画。
///
/// 规则与前端 `quality.ts` 的 `scaleFor` 一致：短边对齐档位，同时长边不超过档位的
/// 16:9 宽度，所以 1920×1200 选 1080p 得到 1728×1080 而不是被拉伸的 1920×1080。
/// 绝不放大。
fn encode_size_for(resolution: u32, width: u32, height: u32) -> Option<(u32, u32)> {
    if resolution == 0 || width == 0 || height == 0 {
        return None;
    }
    let short = width.min(height) as f64;
    let long = width.max(height) as f64;
    let scale = (resolution as f64 / short)
        .min(resolution as f64 * 16.0 / 9.0 / long)
        .min(1.0);
    if scale >= 1.0 {
        return None;
    }
    let w = ((width as f64 * scale) as u32 & !1).max(16);
    let h = ((height as f64 * scale) as u32 & !1).max(16);
    Some((w, h))
}

/// 采集源的原生尺寸（用来在建设备前先算出编码尺寸）。
fn source_size(params: &CaptureParams) -> Option<(u32, u32)> {
    if let Some(window) = params.window {
        return raycapture::window_size(window);
    }
    let outputs = raycapture::gpu::list_outputs().ok()?;
    let picked = match params.output {
        Some(index) => outputs.into_iter().find(|item| item.index == index),
        None => outputs.into_iter().find(|item| item.attached_to_desktop),
    }?;
    Some((picked.width, picked.height))
}

fn capture_config(params: &CaptureParams, encode_size: Option<(u32, u32)>) -> CaptureConfig {
    CaptureConfig {
        fps: params.fps,
        bitrate: params.bitrate,
        output: params.output,
        window: params.window,
        encode_size,
        gop_length: params.fps,
        profile: Profile::Main,
    }
}

/// 用编码器实例刷新 `MediaInfo` 与 fmtp。返回是否拿到了真实 SPS。
fn refresh_info(
    encoder: &ScreenEncoder,
    params: &CaptureParams,
    has_audio: bool,
    info: &Arc<Mutex<MediaInfo>>,
    fmtp: &Arc<Mutex<String>>,
) -> bool {
    let width = encoder.width();
    let height = encoder.height();
    let encode_width = encoder.encode_width();
    let encode_height = encoder.encode_height();
    let sps = encoder.sps();
    let (profile_level_id, profile, level) = match sps {
        Some(sps) => (
            sps.profile_level_id(),
            sps.profile_name().to_string(),
            sps.level_name(),
        ),
        None => {
            let level = level_for(encode_width, encode_height, params.fps);
            (
                format!("4d40{level:02x}"),
                "Main".to_string(),
                format!("{}.0", level / 10),
            )
        }
    };
    let path = encoder.path();
    *fmtp.lock().unwrap() = format!(
        "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id={profile_level_id}"
    );
    *info.lock().unwrap() = MediaInfo {
        width,
        height,
        encode_width,
        encode_height,
        fps: params.fps,
        bitrate: params.bitrate,
        path: match path {
            raycapture::FramePath::ZeroCopy => "zero-copy".into(),
            raycapture::FramePath::CpuBridge => "cpu-bridge".into(),
        },
        path_desc: path.describe().to_string(),
        profile_level_id,
        profile,
        level,
        driver_version: encoder.driver_version(),
        has_audio,
        source_kind: params.source_kind().to_string(),
    };
    sps.is_some()
}

// ---------------- 命令 ----------------

/// 列出可采集的显示器。
#[tauri::command]
pub async fn share_media_outputs() -> Result<Vec<OutputDto>, String> {
    let outputs = tokio::task::spawn_blocking(raycapture::gpu::list_outputs)
        .await
        .map_err(|e| error::code("media", "enum-failed", format!("枚举显示器失败：{e}")))?
        .map_err(|e| error::code("media", "enum-failed", e.to_string()))?;
    Ok(outputs
        .into_iter()
        .map(|item| OutputDto {
            index: item.index,
            name: item.name,
            width: item.width,
            height: item.height,
            attached_to_desktop: item.attached_to_desktop,
            adapter_index: item.adapter_index,
        })
        .collect())
}

/// 列出可采集的窗口。
#[tauri::command]
pub async fn share_media_windows() -> Result<Vec<WindowDto>, String> {
    let windows = tokio::task::spawn_blocking(raycapture::list_windows)
        .await
        .map_err(|e| error::code("media", "enum-failed", format!("枚举窗口失败：{e}")))?
        .map_err(|e| error::code("media", "enum-failed", e.to_string()))?;
    Ok(windows
        .into_iter()
        .map(|item| WindowDto {
            hwnd: item.hwnd.to_string(),
            title: item.title,
            process_id: item.process_id,
            process_name: item.process_name,
            width: item.width,
            height: item.height,
        })
        .collect())
}

#[tauri::command]
pub async fn share_media_start(
    state: State<'_, Arc<MediaHost>>,
    options: Option<MediaStartOptions>,
) -> Result<MediaInfo, String> {
    let options = options.unwrap_or(MediaStartOptions {
        fps: None,
        bitrate: None,
        output: None,
        window: None,
        resolution: None,
        audio: None,
        uplink_cap: None,
        ice_servers: None,
    });
    stop_session(&state);

    let uplink_cap = options
        .uplink_cap
        .unwrap_or(DEFAULT_UPLINK_CAP)
        .clamp(4_000_000, 100_000_000);
    let window = options.window.as_deref().map(parse_window).transpose()?;
    if let Some(window) = window {
        if raycapture::window_size(window).is_none() {
            return Err(error::code("media", "window-gone", "这个窗口已经关闭了"));
        }
    }
    let params = CaptureParams {
        fps: options.fps.unwrap_or(60).clamp(15, 144),
        bitrate: options
            .bitrate
            .unwrap_or(8_000_000)
            .clamp(1_000_000, 40_000_000),
        resolution: options.resolution.unwrap_or(0),
        output: options.output,
        window,
    };

    let encode_size = source_size(&params)
        .and_then(|(w, h)| encode_size_for(params.resolution, w, h));
    // 编码器起步就用**受上行预算约束**的码率：没有观众时不会触发 refresh_bitrate，
    // 不夹住的话编码器会按档位码率（比如原画 60fps 的 33 Mbps）一直跑，
    // 超过本机实测上行（28 Mbps），观众一连上就先吃一波丢包。
    let initial_bitrate = params.bitrate.min(uplink_cap).max(MIN_BITRATE);
    let mut encoder_params = params.clone();
    encoder_params.bitrate = initial_bitrate;
    let config = capture_config(&encoder_params, encode_size);

    // 建链路要跑一会儿（D3D11 设备 + NVENC 会话），放到阻塞线程。
    let mut encoder = tokio::task::spawn_blocking(move || ScreenEncoder::new(config))
        .await
        .map_err(|e| error::code("media", "init-failed", format!("采集线程启动失败：{e}")))?
        .map_err(|e| error::code("media", "init-failed", e.to_string()))?;

    state.log(format!(
        "媒体链路就绪：采集 {}×{} → 编码 {}×{}，{}，NVENC API {}",
        encoder.width(),
        encoder.height(),
        encoder.encode_width(),
        encoder.encode_height(),
        encoder.path().describe(),
        encoder.driver_version()
    ));

    // 等首帧拿真实 SPS。画面完全静止时采集不出帧，这时按分辨率推 level 兜底。
    let mut first = Vec::with_capacity(512 * 1024);
    let deadline = Instant::now() + FIRST_FRAME_TIMEOUT;
    let mut first_frame = None;
    while Instant::now() < deadline {
        match encoder.next_frame(50, &mut first) {
            Ok(Some(frame)) => {
                first_frame = Some(frame);
                break;
            }
            Ok(None) => continue,
            Err(e) => {
                return Err(error::code("media", "capture-failed", e.to_string()));
            }
        }
    }

    let info = Arc::new(Mutex::new(MediaInfo {
        width: encoder.width(),
        height: encoder.height(),
        encode_width: encoder.encode_width(),
        encode_height: encoder.encode_height(),
        fps: params.fps,
        bitrate: params.bitrate,
        path: String::new(),
        path_desc: String::new(),
        profile_level_id: String::new(),
        profile: String::new(),
        level: String::new(),
        driver_version: encoder.driver_version(),
        has_audio: false,
        source_kind: params.source_kind().to_string(),
    }));
    let fmtp = Arc::new(Mutex::new(String::new()));
    let has_sps = refresh_info(&encoder, &params, false, &info, &fmtp);
    {
        let snapshot = info.lock().unwrap().clone();
        if has_sps {
            state.log(format!(
                "SPS：{} @ Level {}，profile-level-id={}",
                snapshot.profile, snapshot.level, snapshot.profile_level_id
            ));
        } else {
            state.log("桌面静止未出帧，profile-level-id 按分辨率推算");
        }
    }

    let (frames, _) = broadcast::channel::<FramePayload>(FRAME_CHANNEL_CAPACITY);
    let (stop_tx, stop_rx) = oneshot::channel();
    let counters = Arc::new(SharedCounters::default());
    let desired_bitrate = Arc::new(AtomicU32::new(initial_bitrate));
    let paused = Arc::new(AtomicBool::new(false));
    let keyframe = Arc::new(AtomicBool::new(false));
    let fps = Arc::new(AtomicU32::new(params.fps));
    let generation = Arc::new(AtomicU64::new(0));
    let shared_params = Arc::new(Mutex::new(params.clone()));

    // 系统声音：失败就降级成纯画面，不能因为音频起不来而整个共享失败。
    // 目标跟来源走：窗口只抓该窗口所属进程，全屏抓除 RaySpeak 外的全部桌面声音。
    let audio_target = params.audio_target();
    let mut audio_tx = None;
    let mut audio_session = None;
    let mut audio_stop = None;
    if options.audio.unwrap_or(false) {
        match AudioSession::start_with(audio_target).await {
            Ok(session) => {
                let session = Arc::new(session);
                let (tx, _) = broadcast::channel::<AudioPayload>(AUDIO_CHANNEL_CAPACITY);
                let (stop, stop_rx) = oneshot::channel();
                spawn_audio(
                    Arc::clone(&session),
                    tx.clone(),
                    stop_rx,
                    Arc::clone(&paused),
                );
                audio_tx = Some(tx);
                audio_session = Some(session);
                audio_stop = Some(stop);
                info.lock().unwrap().has_audio = true;
                state.log(match audio_target {
                    AudioTarget::Process(pid) => {
                        format!("系统声音已接入（只抓窗口所属进程 {pid}，WASAPI 进程回环 + Opus）")
                    }
                    AudioTarget::ExcludeSelf => {
                        "系统声音已接入（除 RaySpeak 外的全部桌面声音，WASAPI 进程回环 + Opus）"
                            .to_string()
                    }
                });
            }
            Err(e) => {
                state.log(format!("系统声音不可用，本次共享只有画面：{e}"));
            }
        }
    }

    let logger = {
        let app = state.app.clone();
        Arc::new(move |line: String| {
            if let Some(share) = app.try_state::<Arc<super::ShareManager>>() {
                share.log(line);
            }
        }) as Arc<dyn Fn(String) + Send + Sync>
    };
    let ended = {
        let app = state.app.clone();
        Arc::new(move || {
            let _ = app.emit("ts://share-capture-ended", ());
        }) as Arc<dyn Fn() + Send + Sync>
    };

    spawn_capture(CaptureContext {
        encoder: Some(encoder),
        params,
        shared_params: Arc::clone(&shared_params),
        generation: Arc::clone(&generation),
        info: Arc::clone(&info),
        fmtp: Arc::clone(&fmtp),
        fps: Arc::clone(&fps),
        frames: frames.clone(),
        stop: stop_rx,
        counters: Arc::clone(&counters),
        desired_bitrate: Arc::clone(&desired_bitrate),
        paused: Arc::clone(&paused),
        keyframe: Arc::clone(&keyframe),
        first_frame: first_frame.map(|_| first),
        log: logger,
        ended,
    });

    let ice_servers = options
        .ice_servers
        .unwrap_or_default()
        .into_iter()
        .filter(|s| !s.urls.is_empty())
        .map(|s| rtc::peer_connection::configuration::RTCIceServer {
            urls: s.urls,
            username: s.username,
            credential: s.credential,
        })
        .collect();

    let session = Arc::new(Session {
        info: Arc::clone(&info),
        fmtp,
        fps,
        frames,
        audio: audio_tx,
        audio_session: Mutex::new(audio_session),
        audio_stop: Mutex::new(audio_stop),
        stop: Mutex::new(Some(stop_tx)),
        counters,
        started: Instant::now(),
        viewers: Mutex::new(HashMap::new()),
        viewer_cursor: Mutex::new(HashMap::new()),
        ice_servers,
        params: shared_params,
        generation,
        offer_lock: tokio::sync::Mutex::new(()),
        uplink_cap,
        desired_bitrate,
        paused,
        keyframe,
        stream_id: format!("rayspeak-{}", uuid::Uuid::new_v4().simple()),
    });

    *state.session.lock().unwrap() = Some(session);
    let snapshot = info.lock().unwrap().clone();
    Ok(snapshot)
}

#[tauri::command]
pub fn share_media_stop(state: State<'_, Arc<MediaHost>>) {
    stop_session(&state);
}

/// 共享中改画质：码率、帧率、分辨率档位都能立刻生效，观众不用重新连接。
/// 换来源（显示器 / 窗口）会重建采集链路；声音目标跟着来源一起换。
#[tauri::command]
pub fn share_media_reconfigure(
    state: State<'_, Arc<MediaHost>>,
    options: MediaReconfigureOptions,
) -> Result<MediaInfo, String> {
    let session = state
        .session()
        .ok_or_else(|| error::code("media", "not-running", "媒体链路未启动"))?;
    let window = options.window.as_deref().map(parse_window).transpose()?;
    if let Some(window) = window {
        if raycapture::window_size(window).is_none() {
            return Err(error::code("media", "window-gone", "这个窗口已经关闭了"));
        }
    }
    let previous = session.params.lock().unwrap().clone();
    {
        let mut params = session.params.lock().unwrap();
        if let Some(fps) = options.fps {
            params.fps = fps.clamp(15, 144);
        }
        if let Some(resolution) = options.resolution {
            params.resolution = resolution;
        }
        // 来源是互斥的：给了窗口就清掉显示器，反之亦然。
        if let Some(window) = window {
            params.window = Some(window);
        } else if let Some(output) = options.output {
            params.output = Some(output);
            params.window = None;
        }
        if let Some(bitrate) = options.bitrate {
            params.bitrate = bitrate.clamp(1_000_000, 40_000_000);
        }
    }
    // 来源变了：声音目标也要跟着换（窗口只抓它所属进程，全屏抓除自身外的全部）。
    // 换的是采集线程，广播通道不变，所以观众不用重连。
    let current = session.params.lock().unwrap().clone();
    if previous.window != current.window || previous.output != current.output {
        restart_audio(&session, &state);
    }
    // 码率立刻生效；帧率与分辨率由采集线程看到 generation 变化后处理。
    session.refresh_bitrate();
    session.keyframe.store(true, Ordering::Relaxed);
    session.generation.fetch_add(1, Ordering::Relaxed);
    let info = session.info.lock().unwrap().clone();
    // 先把要写进日志的值取出来再 format：`session.params.lock().unwrap().fps` 这类
    // 临时守卫会活到整条语句结束，如果同一个 format! 里还调 `effective_bitrate()`
    //（它内部又要锁 params），std Mutex 不可重入 → 主线程自死锁，采集线程随后卡在
    // 同一把锁上，整条媒体链路停摆（实测复现：reconfigure 后所有命令都不再返回）。
    let fps = session.params.lock().unwrap().fps;
    let bitrate = session.effective_bitrate();
    state.log(format!(
        "画质调整：编码 {}×{} @ {}fps，单路 {:.1} Mbps",
        info.encode_width,
        info.encode_height,
        fps,
        bitrate as f64 / 1e6
    ));
    Ok(info)
}

/// 按当前来源重启声音采集。广播通道沿用原来的，观众端不受影响。
fn restart_audio(session: &Arc<Session>, host: &Arc<MediaHost>) {
    let Some(tx) = session.audio.clone() else {
        return;
    };
    let target = session.params.lock().unwrap().audio_target();
    let session = Arc::clone(session);
    let app = host.app.clone();
    tauri::async_runtime::spawn(async move {
        let log = |line: String| {
            if let Some(share) = app.try_state::<Arc<super::ShareManager>>() {
                share.log(line);
            }
        };
        if let Some(stop) = session.audio_stop.lock().unwrap().take() {
            let _ = stop.send(());
        }
        let old = session.audio_session.lock().unwrap().take();
        if let Some(old) = old {
            old.stop().await;
        }
        match AudioSession::start_with(target).await {
            Ok(next) => {
                let next = Arc::new(next);
                let (stop, stop_rx) = oneshot::channel();
                spawn_audio(
                    Arc::clone(&next),
                    tx,
                    stop_rx,
                    Arc::clone(&session.paused),
                );
                *session.audio_session.lock().unwrap() = Some(next);
                *session.audio_stop.lock().unwrap() = Some(stop);
                log(match target {
                    AudioTarget::Process(pid) => format!("声音已切到窗口所属进程 {pid}"),
                    AudioTarget::ExcludeSelf => "声音已切到全屏（除 RaySpeak 外的全部桌面声音）".to_string(),
                });
            }
            Err(e) => log(format!("切换声音来源失败，本次只有画面：{e}")),
        }
    });
}

#[tauri::command]
pub async fn share_media_offer(
    state: State<'_, Arc<MediaHost>>,
    viewer: String,
) -> Result<String, String> {
    let session = state
        .session()
        .ok_or_else(|| error::code("media", "not-running", "媒体链路未启动"))?;

    // 建连接全程串行：并发进来的第二个 hello 必须等第一个落定，
    // 否则两边都会通过「已在观看」检查，后建的把先建的顶掉。
    let _guard = session.offer_lock.lock().await;

    // 重复请求观看不能重建连接：announce 重播、观众重连探测都会让同一观众连发两次
    // hello。重建会把上一轮已经到达的 answer 丢在被关闭的旧连接上，
    // 新连接永远拿不到 remote description，ICE 就一直卡在 checking（实测复现）。
    {
        let viewers = session.viewers.lock().unwrap();
        if let Some(existing) = viewers.get(&viewer) {
            let viewer_state = existing.stats.lock().unwrap().state;
            if !matches!(viewer_state, Some(ViewerState::Failed) | Some(ViewerState::Closed)) {
                state.log(format!("{viewer} 重复请求观看，复用现有连接"));
                return Err(error::code("media", "already-watching", "该观众已在观看"));
            }
        }
    }

    let on_state = {
        let app = state.app.clone();
        let session = Arc::clone(&session);
        Arc::new(move |id: &str, next: ViewerState| {
            if let Some(share) = app.try_state::<Arc<super::ShareManager>>() {
                share.log(format!("观众 {id} 连接状态：{next:?}"));
            }
            // 掉线就摘掉，让前端把观众移出列表。
            if matches!(next, ViewerState::Failed | ViewerState::Closed) {
                if let Some(viewer) = session.viewers.lock().unwrap().remove(id) {
                    viewer.close();
                }
                session.viewer_cursor.lock().unwrap().remove(id);
                session.refresh_bitrate();
            }
        }) as Arc<dyn Fn(&str, ViewerState) + Send + Sync>
    };

    let options = peer::PeerOptions {
        fmtp: session.fmtp.lock().unwrap().clone(),
        fps: Arc::clone(&session.fps),
        ice_servers: session.ice_servers.clone(),
        viewer_id: viewer.clone(),
        stream_id: session.stream_id.clone(),
        audio: session.audio.as_ref().map(|tx| tx.subscribe()),
    };
    let receiver = session.frames.subscribe();
    let (handle, sdp) = peer::create_viewer(options, receiver, on_state).await?;

    // 新观众等满一个 GOP 才能起播：让它立刻拿到关键帧。
    session.keyframe.store(true, Ordering::Relaxed);

    {
        let mut viewers = session.viewers.lock().unwrap();
        if let Some(old) = viewers.insert(viewer.clone(), Arc::new(handle)) {
            old.close();
        }
    }
    session.refresh_bitrate();
    state.log(format!(
        "已向 {viewer} 发出 offer（{} B），单路码率 {:.1} Mbps",
        sdp.len(),
        session.effective_bitrate() as f64 / 1e6
    ));
    Ok(sdp)
}

#[tauri::command]
pub async fn share_media_answer(
    state: State<'_, Arc<MediaHost>>,
    viewer: String,
    sdp: String,
) -> Result<(), String> {
    let session = state
        .session()
        .ok_or_else(|| error::code("media", "not-running", "媒体链路未启动"))?;
    let handle = {
        let viewers = session.viewers.lock().unwrap();
        viewers
            .get(&viewer)
            .cloned()
            .ok_or_else(|| error::code("media", "no-viewer", "没有这个观众的连接"))?
    };
    peer::apply_answer(&handle, &sdp)
        .await
        .map_err(|e| error::code("media", "bad-answer", e))?;
    state.log(format!("{viewer} 已回 answer，等待画面"));
    Ok(())
}

#[tauri::command]
pub async fn share_media_ice(
    state: State<'_, Arc<MediaHost>>,
    viewer: String,
    candidate: serde_json::Value,
) -> Result<(), String> {
    let session = state
        .session()
        .ok_or_else(|| error::code("media", "not-running", "媒体链路未启动"))?;
    let handle = {
        let viewers = session.viewers.lock().unwrap();
        viewers
            .get(&viewer)
            .cloned()
            .ok_or_else(|| error::code("media", "no-viewer", "没有这个观众的连接"))?
    };
    peer::add_ice_candidate(&handle, candidate)
        .await
        .map_err(|e| error::code("media", "bad-candidate", e))?;
    Ok(())
}

#[tauri::command]
pub fn share_media_close(state: State<'_, Arc<MediaHost>>, viewer: String) {
    let Some(session) = state.session() else { return };
    if let Some(handle) = session.viewers.lock().unwrap().remove(&viewer) {
        handle.close();
    }
    session.viewer_cursor.lock().unwrap().remove(&viewer);
    session.refresh_bitrate();
}

#[tauri::command]
pub fn share_media_stats(state: State<'_, Arc<MediaHost>>) -> MediaStats {
    match state.session() {
        Some(session) => session.stats(),
        None => MediaStats::default(),
    }
}

#[tauri::command]
pub fn share_media_set_bitrate(
    state: State<'_, Arc<MediaHost>>,
    bitrate: f64,
) -> Result<(), String> {
    // 裸参数也走容错：命令参数是前端算出来的码率，同样可能是浮点。
    let bitrate = round_u32(bitrate).ok_or_else(|| {
        error::code("media", "bad-bitrate", format!("码率超出范围：{bitrate}"))
    })?;
    let session = state
        .session()
        .ok_or_else(|| error::code("media", "not-running", "媒体链路未启动"))?;
    let bitrate = bitrate.clamp(1_000_000, 40_000_000);
    // 改的是「单个观众的目标码率」；实际值还要受上行总预算约束。
    session.params.lock().unwrap().bitrate = bitrate;
    session.refresh_bitrate();
    session.keyframe.store(true, Ordering::Relaxed);
    let effective = session.desired_bitrate.load(Ordering::Relaxed);
    state.log(format!("码率调整为 {:.1} Mbps", effective as f64 / 1e6));
    Ok(())
}

#[tauri::command]
pub fn share_media_pause(state: State<'_, Arc<MediaHost>>, paused: bool) {
    if let Some(session) = state.session() {
        session.paused.store(paused, Ordering::Relaxed);
    }
}

#[tauri::command]
pub fn share_media_request_keyframe(state: State<'_, Arc<MediaHost>>) {
    if let Some(session) = state.session() {
        session.keyframe.store(true, Ordering::Relaxed);
    }
}

// ---------------- 内部 ----------------

fn stop_session(host: &Arc<MediaHost>) {
    let session = host.session.lock().unwrap().take();
    let Some(session) = session else { return };
    if let Some(stop) = session.stop.lock().unwrap().take() {
        let _ = stop.send(());
    }
    if let Some(stop) = session.audio_stop.lock().unwrap().take() {
        let _ = stop.send(());
    }
    for (_, viewer) in session.viewers.lock().unwrap().drain() {
        viewer.close();
    }
    // 音频会话的线程要 join，放到异步任务里收尾，别阻塞命令返回。
    if let Some(audio) = session.audio_session.lock().unwrap().take() {
        tauri::async_runtime::spawn(async move { audio.stop().await });
    }
    host.log("媒体链路已停止");
}

/// 采集线程的上下文。
struct CaptureContext {
    /// 重建链路时先置 `None` 把旧的复制器与编码器会话释放掉。
    encoder: Option<ScreenEncoder>,
    params: CaptureParams,
    shared_params: Arc<Mutex<CaptureParams>>,
    generation: Arc<AtomicU64>,
    info: Arc<Mutex<MediaInfo>>,
    fmtp: Arc<Mutex<String>>,
    fps: Arc<AtomicU32>,
    frames: broadcast::Sender<FramePayload>,
    stop: oneshot::Receiver<()>,
    counters: Arc<SharedCounters>,
    desired_bitrate: Arc<AtomicU32>,
    paused: Arc<AtomicBool>,
    keyframe: Arc<AtomicBool>,
    first_frame: Option<Vec<u8>>,
    log: Arc<dyn Fn(String) + Send + Sync>,
    /// 采集来源结束（窗口被关掉）时通知前端收尾。
    ended: Arc<dyn Fn() + Send + Sync>,
}

/// 广播一帧并累加计数。
fn publish_frame(
    frames: &broadcast::Sender<FramePayload>,
    counters: &SharedCounters,
    data: Vec<u8>,
    is_keyframe: bool,
    index: &mut u64,
) {
    if data.is_empty() {
        return;
    }
    counters.frames.fetch_add(1, Ordering::Relaxed);
    counters
        .bytes
        .fetch_add(data.len() as u64, Ordering::Relaxed);
    if is_keyframe {
        counters.keyframes.fetch_add(1, Ordering::Relaxed);
    }
    // 没有观众时也要编码吗？不需要——broadcast 没有订阅者时 send 直接丢弃，
    // 但编码器已经在 next_frame 里跑过了，这里不做额外判断。
    let _ = frames.send(FramePayload {
        data: bytes::Bytes::from(data),
        is_keyframe,
        index: *index,
    });
    *index += 1;
}

/// 采集线程：DXGI 抓帧 → NVENC 编码 → 广播给所有观众。
fn spawn_capture(mut ctx: CaptureContext) {
    std::thread::spawn(move || {
        let mut index = 0u64;
        let mut applied_generation = ctx.generation.load(Ordering::Relaxed);
        let mut applied_bitrate = ctx.desired_bitrate.load(Ordering::Relaxed);
        let mut failures = 0u32;
        let mut next = Instant::now();
        // 重建后要等第一帧出来才有真实 SPS：先按分辨率推算，出了帧再刷新一次。
        let mut pending_refresh = false;

        if let Some(data) = ctx.first_frame.take() {
            let key = raycapture::is_keyframe(&data);
            publish_frame(&ctx.frames, &ctx.counters, data, key, &mut index);
        }

        loop {
            if ctx.stop.try_recv().is_ok() {
                break;
            }
            if ctx.paused.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(30));
                next = Instant::now();
                continue;
            }

            // 画质档位或来源变了：帧率/分辨率/来源要重建编码器，码率走运行时重配。
            let generation = ctx.generation.load(Ordering::Relaxed);
            if generation != applied_generation {
                applied_generation = generation;
                let wanted = ctx.shared_params.lock().unwrap().clone();
                if wanted.fps != ctx.params.fps
                    || wanted.resolution != ctx.params.resolution
                    || wanted.output != ctx.params.output
                    || wanted.window != ctx.params.window
                {
                    match rebuild_encoder(&mut ctx, &wanted) {
                        Ok(()) => {
                            ctx.counters.rebuilds.fetch_add(1, Ordering::Relaxed);
                            failures = 0;
                            pending_refresh = true;
                        }
                        Err(e) => {
                            (ctx.log)(format!("重建编码器失败：{e}"));
                            break;
                        }
                    }
                }
                ctx.params = wanted;
                ctx.fps.store(ctx.params.fps, Ordering::Relaxed);
                applied_bitrate = 0; // 强制下一轮按新码率重配
            }

            let want = ctx.desired_bitrate.load(Ordering::Relaxed);
            if want != applied_bitrate {
                if let Some(encoder) = ctx.encoder.as_mut() {
                    if encoder.set_bitrate(want).is_ok() {
                        applied_bitrate = want;
                    }
                }
            }
            if ctx.keyframe.swap(false, Ordering::Relaxed) {
                if let Some(encoder) = ctx.encoder.as_mut() {
                    let _ = encoder.force_keyframe();
                }
            }

            let mut buf = Vec::with_capacity(256 * 1024);
            let result = match ctx.encoder.as_mut() {
                Some(encoder) => encoder.next_frame(16, &mut buf),
                None => break,
            };
            match result {
                Ok(Some(frame)) => {
                    ctx.counters
                        .encode_us
                        .store((frame.encode_ms * 1000.0) as u64, Ordering::Relaxed);
                    ctx.counters
                        .transfer_us
                        .store((frame.transfer_ms * 1000.0) as u64, Ordering::Relaxed);
                    ctx.counters.bitrate.store(applied_bitrate, Ordering::Relaxed);

                    if pending_refresh {
                        pending_refresh = false;
                        if let Some(encoder) = ctx.encoder.as_ref() {
                            let has_audio = ctx.info.lock().unwrap().has_audio;
                            let has_sps =
                                refresh_info(encoder, &ctx.params, has_audio, &ctx.info, &ctx.fmtp);
                            let info = ctx.info.lock().unwrap().clone();
                            (ctx.log)(format!(
                                "重建完成：{}×{} @ {}fps，{}@{}（{}）",
                                info.encode_width,
                                info.encode_height,
                                ctx.params.fps,
                                info.profile,
                                info.level,
                                if has_sps { "真实 SPS" } else { "按分辨率推算" }
                            ));
                        }
                    }

                    publish_frame(
                        &ctx.frames,
                        &ctx.counters,
                        buf,
                        frame.is_keyframe,
                        &mut index,
                    );

                    // DXGI 按显示器刷新率交付（165Hz 屏会给 165fps），必须自己节流。
                    let interval = Duration::from_micros(1_000_000 / ctx.params.fps.max(1) as u64);
                    next += interval;
                    let now = Instant::now();
                    if next > now {
                        std::thread::sleep(next - now);
                    } else {
                        next = now; // 落后太多就重新对齐，不要追赶
                    }
                }
                Ok(None) => {
                    ctx.counters.timeouts.fetch_add(1, Ordering::Relaxed);
                }
                Err(raycapture::CaptureError::AccessLost(_)) => {
                    // 改了显示器分辨率 / 切换显示器 / 锁屏 / 窗口改了大小：丢掉整条链路重建。
                    (ctx.log)("采集会话失效（改分辨率 / 锁屏 / 换显示器 / 窗口改大小），尝试重建".into());
                    if failures >= MAX_REBUILD_ATTEMPTS {
                        (ctx.log)("连续重建失败，媒体链路停止".into());
                        break;
                    }
                    failures += 1;
                    std::thread::sleep(REBUILD_RETRY);
                    let wanted = ctx.shared_params.lock().unwrap().clone();
                    match rebuild_encoder(&mut ctx, &wanted) {
                        Ok(()) => {
                            ctx.counters.rebuilds.fetch_add(1, Ordering::Relaxed);
                            ctx.params = wanted;
                            ctx.fps.store(ctx.params.fps, Ordering::Relaxed);
                            applied_bitrate = 0;
                            pending_refresh = true;
                        }
                        Err(e) => {
                            (ctx.log)(format!("重建失败：{e}"));
                        }
                    }
                }
                Err(raycapture::CaptureError::SourceEnded(reason)) => {
                    // 被共享的窗口关掉了：重建没有意义，直接收尾并让界面停止共享。
                    (ctx.log)(format!("采集来源已结束：{reason}"));
                    (ctx.ended)();
                    break;
                }
                Err(e) => {
                    (ctx.log)(format!("采集出错，媒体链路停止：{e}"));
                    break;
                }
            }
        }
    });
}

/// 丢掉旧编码器、按新参数重建。
///
/// 必须先释放旧的：同一个输出上不能同时存在两个桌面复制会话。
/// 重建后第一帧就是带新 SPS/PPS 的 IDR，观众按带内参数集直接切分辨率。
fn rebuild_encoder(ctx: &mut CaptureContext, params: &CaptureParams) -> Result<(), String> {
    let size = source_size(params)
        .and_then(|(w, h)| encode_size_for(params.resolution, w, h));
    let config = capture_config(params, size);
    let has_audio = ctx.info.lock().unwrap().has_audio;

    ctx.encoder = None;
    let encoder = ScreenEncoder::new(config).map_err(|e| e.to_string())?;
    ctx.encoder = Some(encoder);

    // 先按新尺寸刷新一次（此时还没有 SPS，profile-level-id 按分辨率推算），
    // 真正出帧后采集线程会再刷一次。
    if let Some(encoder) = ctx.encoder.as_ref() {
        refresh_info(encoder, params, has_audio, &ctx.info, &ctx.fmtp);
    }
    Ok(())
}

/// 音频线程：WASAPI 回环 → Opus → 广播。
fn spawn_audio(
    session: Arc<AudioSession>,
    tx: broadcast::Sender<AudioPayload>,
    mut stop: oneshot::Receiver<()>,
    paused: Arc<AtomicBool>,
) {
    use audiopus::coder::Encoder as OpusEncoder;
    use audiopus::{Application, Bitrate, Channels, SampleRate};

    std::thread::spawn(move || {
        let channels = session.info().channels as usize;
        let frame_samples = (peer::AUDIO_CLOCK_RATE as usize / 1000) * peer::AUDIO_FRAME_MS as usize;
        let chunk_len = frame_samples * channels;

        let mut encoder = match OpusEncoder::new(SampleRate::Hz48000, Channels::Stereo, Application::Audio) {
            Ok(encoder) => encoder,
            Err(e) => {
                eprintln!("创建 Opus 编码器失败：{e}");
                return;
            }
        };
        // 音乐为主（游戏、播放器），给 128 kbps；开带内 FEC，观众丢包时听感更稳。
        let _ = encoder.set_bitrate(Bitrate::BitsPerSecond(128_000));
        let _ = encoder.set_inband_fec(true);
        let _ = encoder.set_packet_loss_perc(5);

        let mut pending: Vec<f32> = Vec::with_capacity(chunk_len * 4);
        let mut out = vec![0u8; 4000];
        loop {
            if stop.try_recv().is_ok() {
                break;
            }
            if paused.load(Ordering::Relaxed) {
                // 暂停时丢掉积压，恢复后不会补发一大段旧声音。
                pending.clear();
                let _ = session.read_interleaved(frame_samples * 8);
                std::thread::sleep(Duration::from_millis(20));
                continue;
            }
            let samples = session.read_interleaved(frame_samples * 4);
            if samples.is_empty() {
                // 环形缓冲空了：WASAPI 还没交付新数据，稍等一下再来。
                std::thread::sleep(Duration::from_millis(5));
                continue;
            }
            pending.extend_from_slice(&samples);
            while pending.len() >= chunk_len {
                let chunk: Vec<f32> = pending.drain(..chunk_len).collect();
                match encoder.encode_float(&chunk, &mut out) {
                    Ok(size) if size > 0 => {
                        let _ = tx.send(AudioPayload {
                            data: bytes::Bytes::copy_from_slice(&out[..size]),
                        });
                    }
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
        }
    });
}

pub fn setup(app: &tauri::App) {
    app.manage(Arc::new(MediaHost::new(app.handle().clone())));
}
