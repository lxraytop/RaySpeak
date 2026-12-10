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
//! 码率按观众数自适应、以及把状态暴露给前端。
//!
//! ## 分工
//!
//! 前端 `host.ts` 仍然负责角色状态机（谁在共享、准入、announce 重播、暂停恢复），
//! 媒体面通过 `share_media_*` 命令驱动。这样断线重连时不会出现两份状态对不上。

pub mod peer;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{broadcast, oneshot};

use raycapture::{CaptureConfig, Profile, ScreenEncoder};

use super::error;
use peer::{FramePayload, SharedCounters, Viewer, ViewerState};

/// 帧广播缓冲。观众跟不上时丢旧帧而不是阻塞采集线程。
const FRAME_CHANNEL_CAPACITY: usize = 8;
/// 编码参数（SPS）最多等这么久。桌面完全静止时 DXGI 不出帧。
const FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(4);
/// 默认上行总预算（bps）。多观众时按人数平分。
const DEFAULT_UPLINK_CAP: u32 = 24_000_000;
/// 无论几个观众，单路码率不低于这个值，否则文字会糊。
const MIN_BITRATE: u32 = 2_000_000;

/// 启动参数。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaStartOptions {
    pub fps: Option<u32>,
    /// 单个观众的目标码率（bps）。
    pub bitrate: Option<u32>,
    /// 采集哪个显示器，`None` = 第一个已连接桌面的。
    pub output: Option<u32>,
    /// 上行总预算（bps），多观众时按人数平分。
    pub uplink_cap: Option<u32>,
    pub ice_servers: Option<Vec<IceServerInput>>,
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
    pub width: u32,
    pub height: u32,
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
}

/// 单个观众的报告。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewerReport {
    pub id: String,
    pub state: ViewerState,
    pub frames_sent: u64,
    pub bytes_sent: u64,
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

struct Session {
    info: MediaInfo,
    frames: broadcast::Sender<FramePayload>,
    stop: Mutex<Option<oneshot::Sender<()>>>,
    counters: Arc<SharedCounters>,
    started: Instant,
    viewers: Mutex<HashMap<String, Arc<Viewer>>>,
    /// 每个观众已发送的字节数快照，用来算单个观众的码率。
    viewer_cursor: Mutex<HashMap<String, (u64, Instant)>>,
    fmtp: String,
    fps: u32,
    ice_servers: Vec<rtc::peer_connection::configuration::RTCIceServer>,
    base_bitrate: u32,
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
        self.base_bitrate.min(share).max(MIN_BITRATE)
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
                    bitrate_mbps,
                }
            })
            .collect();
        MediaStats {
            running: true,
            info: Some(self.info.clone()),
            capture: counters,
            viewers,
            effective_bitrate: self.effective_bitrate(),
            base_bitrate: self.base_bitrate,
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

// ---------------- 命令 ----------------

#[tauri::command]
pub async fn share_media_start(
    state: State<'_, Arc<MediaHost>>,
    options: Option<MediaStartOptions>,
) -> Result<MediaInfo, String> {
    let options = options.unwrap_or(MediaStartOptions {
        fps: None,
        bitrate: None,
        output: None,
        uplink_cap: None,
        ice_servers: None,
    });
    stop_session(&state);

    let fps = options.fps.unwrap_or(60).clamp(15, 144);
    let base_bitrate = options.bitrate.unwrap_or(8_000_000).clamp(1_000_000, 40_000_000);
    let uplink_cap = options
        .uplink_cap
        .unwrap_or(DEFAULT_UPLINK_CAP)
        .clamp(4_000_000, 100_000_000);

    let config = CaptureConfig {
        fps,
        bitrate: base_bitrate,
        output: options.output,
        gop_length: fps,
        profile: Profile::Main,
    };

    // 建链路要跑一会儿（D3D11 设备 + NVENC 会话），放到阻塞线程。
    let mut encoder = tokio::task::spawn_blocking(move || ScreenEncoder::new(config))
        .await
        .map_err(|e| error::code("media", "init-failed", format!("采集线程启动失败：{e}")))?
        .map_err(|e| error::code("media", "init-failed", e.to_string()))?;

    let width = encoder.width();
    let height = encoder.height();
    let path = encoder.path();
    let driver_version = encoder.driver_version();
    state.log(format!(
        "媒体链路就绪：{width}×{height}，{}，NVENC API {driver_version}",
        path.describe()
    ));

    // 等首帧拿真实 SPS。桌面完全静止时 DXGI 不出帧，这时按分辨率推 level 兜底。
    let mut first = Vec::with_capacity(512 * 1024);
    let deadline = Instant::now() + FIRST_FRAME_TIMEOUT;
    let mut sps = None;
    let mut first_frame = None;
    while Instant::now() < deadline {
        match encoder.next_frame(50, &mut first) {
            Ok(Some(frame)) => {
                sps = encoder.sps();
                first_frame = Some(frame);
                break;
            }
            Ok(None) => continue,
            Err(e) => {
                return Err(error::code("media", "capture-failed", e.to_string()));
            }
        }
    }

    let profile_level_id = match sps {
        Some(info) => info.profile_level_id(),
        None => format!("4d40{:02x}", level_for(width, height, fps)),
    };
    let (profile, level) = match sps {
        Some(info) => (info.profile_name().to_string(), info.level_name()),
        None => ("Main".to_string(), format!("{}.0", level_for(width, height, fps) / 10)),
    };
    let fmtp = format!(
        "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id={profile_level_id}"
    );
    if sps.is_none() {
        state.log("桌面静止未出帧，profile-level-id 按分辨率推算");
    } else {
        state.log(format!("SPS：{profile} @ Level {level}，profile-level-id={profile_level_id}"));
    }

    let info = MediaInfo {
        width,
        height,
        fps,
        bitrate: base_bitrate,
        path: match path {
            raycapture::FramePath::ZeroCopy => "zero-copy".into(),
            raycapture::FramePath::CpuBridge => "cpu-bridge".into(),
        },
        path_desc: path.describe().to_string(),
        profile_level_id,
        profile,
        level,
        driver_version,
    };

    let (frames, _) = broadcast::channel::<FramePayload>(FRAME_CHANNEL_CAPACITY);
    let (stop_tx, stop_rx) = oneshot::channel();
    let counters = Arc::new(SharedCounters::default());
    let desired_bitrate = Arc::new(AtomicU32::new(base_bitrate));
    let paused = Arc::new(AtomicBool::new(false));
    let keyframe = Arc::new(AtomicBool::new(false));

    spawn_capture(
        encoder,
        frames.clone(),
        stop_rx,
        Arc::clone(&counters),
        Arc::clone(&desired_bitrate),
        Arc::clone(&paused),
        Arc::clone(&keyframe),
        fps,
        first_frame.map(|_| first),
    );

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
        info: info.clone(),
        frames,
        stop: Mutex::new(Some(stop_tx)),
        counters,
        started: Instant::now(),
        viewers: Mutex::new(HashMap::new()),
        viewer_cursor: Mutex::new(HashMap::new()),
        fmtp,
        fps,
        ice_servers,
        base_bitrate,
        uplink_cap,
        desired_bitrate,
        paused,
        keyframe,
        stream_id: format!("rayspeak-{}", uuid::Uuid::new_v4().simple()),
    });

    *state.session.lock().unwrap() = Some(session);
    Ok(info)
}

#[tauri::command]
pub fn share_media_stop(state: State<'_, Arc<MediaHost>>) {
    stop_session(&state);
}

#[tauri::command]
pub async fn share_media_offer(
    state: State<'_, Arc<MediaHost>>,
    viewer: String,
) -> Result<String, String> {
    let session = state
        .session()
        .ok_or_else(|| error::code("media", "not-running", "媒体链路未启动"))?;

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
        fmtp: session.fmtp.clone(),
        fps: session.fps,
        ice_servers: session.ice_servers.clone(),
        viewer_id: viewer.clone(),
        stream_id: session.stream_id.clone(),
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
pub fn share_media_set_bitrate(state: State<'_, Arc<MediaHost>>, bitrate: u32) -> Result<(), String> {
    let session = state
        .session()
        .ok_or_else(|| error::code("media", "not-running", "媒体链路未启动"))?;
    let bitrate = bitrate.clamp(1_000_000, 40_000_000);
    // 改的是「单个观众的目标码率」；实际值还要受上行总预算约束。
    let effective = bitrate.min(session.uplink_cap).max(MIN_BITRATE);
    session.desired_bitrate.store(effective, Ordering::Relaxed);
    session.keyframe.store(true, Ordering::Relaxed);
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
    for (_, viewer) in session.viewers.lock().unwrap().drain() {
        viewer.close();
    }
    host.log("媒体链路已停止");
}

/// 采集线程：DXGI 抓帧 → NVENC 编码 → 广播给所有观众。
#[allow(clippy::too_many_arguments)]
fn spawn_capture(
    mut encoder: ScreenEncoder,
    frames: broadcast::Sender<FramePayload>,
    mut stop: oneshot::Receiver<()>,
    counters: Arc<SharedCounters>,
    desired_bitrate: Arc<AtomicU32>,
    paused: Arc<AtomicBool>,
    keyframe: Arc<AtomicBool>,
    fps: u32,
    first_frame: Option<Vec<u8>>,
) {
    std::thread::spawn(move || {
        let frame_interval = Duration::from_micros(1_000_000 / fps.max(1) as u64);
        let mut next = Instant::now();
        let mut applied_bitrate = desired_bitrate.load(Ordering::Relaxed);
        let mut index = 0u64;

        let mut publish = |data: Vec<u8>, is_keyframe: bool, counters: &SharedCounters| {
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
            let payload = FramePayload {
                data: bytes::Bytes::from(data),
                is_keyframe,
                index,
            };
            index += 1;
            // 没有观众时也要编码吗？不需要——直接丢弃，编码器也不跑。
            let _ = frames.send(payload);
        };

        if let Some(data) = first_frame {
            let key = raycapture::is_keyframe(&data);
            publish(data, key, &counters);
        }

        loop {
            if stop.try_recv().is_ok() {
                break;
            }
            if paused.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(30));
                next = Instant::now();
                continue;
            }

            let want = desired_bitrate.load(Ordering::Relaxed);
            if want != applied_bitrate {
                if encoder.set_bitrate(want).is_ok() {
                    applied_bitrate = want;
                }
            }
            if keyframe.swap(false, Ordering::Relaxed) {
                let _ = encoder.force_keyframe();
            }

            let mut buf = Vec::with_capacity(256 * 1024);
            match encoder.next_frame(16, &mut buf) {
                Ok(Some(frame)) => {
                    counters
                        .encode_us
                        .store((frame.encode_ms * 1000.0) as u64, Ordering::Relaxed);
                    counters
                        .transfer_us
                        .store((frame.transfer_ms * 1000.0) as u64, Ordering::Relaxed);
                    counters.bitrate.store(applied_bitrate, Ordering::Relaxed);
                    publish(buf, frame.is_keyframe, &counters);

                    // DXGI 按显示器刷新率交付（165Hz 屏会给 165fps），必须自己节流。
                    next += frame_interval;
                    let now = Instant::now();
                    if next > now {
                        std::thread::sleep(next - now);
                    } else {
                        next = now;
                    }
                }
                Ok(None) => {
                    counters.timeouts.fetch_add(1, Ordering::Relaxed);
                }
                Err(raycapture::CaptureError::AccessLost(_)) => {
                    // 改了分辨率 / 切换显示器 / 锁屏：整个链路都要重建。
                    break;
                }
                Err(_) => break,
            }
        }
    });
}

pub fn setup(app: &tauri::App) {
    app.manage(Arc::new(MediaHost::new(app.handle().clone())));
}
