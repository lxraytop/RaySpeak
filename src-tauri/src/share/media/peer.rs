//! 媒体主机的 WebRTC 侧：每个观众一个 PeerConnection，共享同一条 NVENC 码流。
//!
//! ## 协商方向
//!
//! 与 piik / 火山 SDK 一致：**共享者持轨道并发 offer，观众只回 answer**。
//! 观众端是标准浏览器 WebRTC，零改动。
//!
//! ## 为什么不等 trickle ICE
//!
//! 主机侧等 ICE 收集完成后再返回完整 SDP（一条消息），前端不需要维护候选缓存与
//! flush 顺序——之前在自写观众探针上踩过「setLocalDescription 之前丢弃候选，
//! ICE 永远停在 checking」的坑。对称地，观众端的候选由前端转发过来，走
//! [`add_ice_candidate`]。
//!
//! ## 音频
//!
//! 系统声音由 Rust 侧 WASAPI 回环采集、Opus 编码后走 `broadcast`，与视频同一套模型：
//! 一份码流广播给所有观众，每个观众各自 packetize。观众端是浏览器，offer 里出现
//! 音频轨它就自动接，不需要任何改动。

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use rtc::interceptor::Registry;
use rtc::media::Sample;
use rtc::media_stream::MediaStreamTrack;
use rtc::peer_connection::configuration::interceptor_registry::register_default_interceptors;
use rtc::peer_connection::configuration::media_engine::{
    MIME_TYPE_H264, MIME_TYPE_OPUS, MediaEngine,
};
use rtc::peer_connection::configuration::{RTCConfigurationBuilder, RTCIceServer};
use rtc::peer_connection::sdp::RTCSessionDescription;
use rtc::peer_connection::transport::RTCIceCandidateInit;
use rtc::rtp_transceiver::rtp_sender::{
    RTCRtpCodec, RTCRtpCodecParameters, RTCRtpCodingParameters, RTCRtpEncodingParameters,
    RtpCodecKind,
};
use webrtc::media_stream::track_local::TrackLocal;
use webrtc::media_stream::track_local::static_sample::TrackLocalStaticSample;
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCIceGatheringState,
    RTCPeerConnectionState,
};
use webrtc::runtime::{Sender, channel};

/// H.264 RTP 时钟频率。
pub const CLOCK_RATE: u32 = 90_000;
/// 动态负载类型。浏览器 offer 里常见的是 102/96，固定用一个即可。
pub const PAYLOAD_TYPE: u8 = 102;
/// Opus RTP 时钟频率（与采样率一致）。
pub const AUDIO_CLOCK_RATE: u32 = 48_000;
/// Opus 负载类型。
pub const AUDIO_PAYLOAD_TYPE: u8 = 111;
/// 一帧 Opus 的时长（毫秒）。20ms 是 WebRTC 的惯例。
pub const AUDIO_FRAME_MS: u32 = 20;

/// 一帧编码结果，广播给所有观众。
#[derive(Debug, Clone)]
pub struct FramePayload {
    pub data: Bytes,
    #[allow(dead_code)]
    pub is_keyframe: bool,
    #[allow(dead_code)]
    pub index: u64,
}

/// 一帧 Opus 码流，广播给所有观众。
#[derive(Debug, Clone)]
pub struct AudioPayload {
    pub data: Bytes,
}

/// 观众连接状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ViewerState {
    Connecting,
    Watching,
    Failed,
    Closed,
}

/// 单个观众的实时统计。
#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewerStats {
    pub frames_sent: u64,
    pub bytes_sent: u64,
    pub audio_packets_sent: u64,
    pub state: Option<ViewerState>,
}

/// 一个观众的连接。
pub struct Viewer {
    #[allow(dead_code)]
    pub id: String,
    #[allow(dead_code)]
    pub pc: Arc<dyn PeerConnection>,
    /// 视频与音频各一个发送任务。
    tasks: Vec<tokio::task::JoinHandle<()>>,
    pub stats: Arc<Mutex<ViewerStats>>,
}

impl Viewer {
    pub fn close(&self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

/// 事件回调：把连接状态变化通知上层（写日志 / 更新观众列表）。
#[derive(Clone)]
struct Handler {
    viewer_id: String,
    gather_complete_tx: Sender<()>,
    state: Arc<Mutex<ViewerState>>,
    /// 统计里的状态字段：上层（`share_media_stats`）读的是它，
    /// 不同步的话观众在界面上永远显示「连接中」。
    stats: Arc<Mutex<ViewerStats>>,
    on_state: Arc<dyn Fn(&str, ViewerState) + Send + Sync>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.gather_complete_tx.try_send(());
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        let next = match state {
            RTCPeerConnectionState::Connected => ViewerState::Watching,
            RTCPeerConnectionState::Failed => ViewerState::Failed,
            RTCPeerConnectionState::Closed => ViewerState::Closed,
            RTCPeerConnectionState::Disconnected => ViewerState::Failed,
            _ => return,
        };
        *self.state.lock().unwrap() = next;
        self.stats.lock().unwrap().state = Some(next);
        (self.on_state)(&self.viewer_id, next);
    }
}

/// 建连接所需的参数。
pub struct PeerOptions {
    /// SDP fmtp，必须用从首帧 SPS 读出的真实 profile-level-id。
    pub fmtp: String,
    /// 当前帧率。共享中改帧率不需要重建连接，发送任务每帧读一次。
    pub fps: Arc<AtomicU32>,
    pub ice_servers: Vec<RTCIceServer>,
    pub viewer_id: String,
    pub stream_id: String,
    /// 有系统声音时给一个订阅端；`None` 表示纯画面。
    pub audio: Option<tokio::sync::broadcast::Receiver<AudioPayload>>,
}

/// 为一个观众建 PeerConnection 并返回完整 offer SDP。
///
/// 返回后调用方把 SDP 发给观众；观众回 answer 再调 [`apply_answer`]。
pub async fn create_viewer(
    options: PeerOptions,
    frames: tokio::sync::broadcast::Receiver<FramePayload>,
    on_state: Arc<dyn Fn(&str, ViewerState) + Send + Sync>,
) -> Result<(Viewer, String), String> {
    let mut media_engine = MediaEngine::default();
    let video_codec = RTCRtpCodec {
        mime_type: MIME_TYPE_H264.to_owned(),
        clock_rate: CLOCK_RATE,
        channels: 0,
        sdp_fmtp_line: options.fmtp.clone(),
        rtcp_feedback: vec![],
    };
    media_engine
        .register_codec(
            RTCRtpCodecParameters {
                rtp_codec: video_codec.clone(),
                payload_type: PAYLOAD_TYPE,
                ..Default::default()
            },
            RtpCodecKind::Video,
        )
        .map_err(|e| format!("注册 H.264 编解码器失败：{e}"))?;

    let audio_codec = if options.audio.is_some() {
        let codec = RTCRtpCodec {
            mime_type: MIME_TYPE_OPUS.to_owned(),
            clock_rate: AUDIO_CLOCK_RATE,
            channels: 2,
            sdp_fmtp_line: "minptime=10;useinbandfec=1".to_owned(),
            rtcp_feedback: vec![],
        };
        media_engine
            .register_codec(
                RTCRtpCodecParameters {
                    rtp_codec: codec.clone(),
                    payload_type: AUDIO_PAYLOAD_TYPE,
                    ..Default::default()
                },
                RtpCodecKind::Audio,
            )
            .map_err(|e| format!("注册 Opus 编解码器失败：{e}"))?;
        Some(codec)
    } else {
        None
    };

    let registry = register_default_interceptors(Registry::new(), &mut media_engine)
        .map_err(|e| format!("注册拦截器失败：{e}"))?;

    let config = RTCConfigurationBuilder::new()
        .with_ice_servers(options.ice_servers)
        .build();

    let (gather_complete_tx, mut gather_complete_rx) = channel::<()>(1);
    let state = Arc::new(Mutex::new(ViewerState::Connecting));
    let stats = Arc::new(Mutex::new(ViewerStats::default()));
    let handler = Arc::new(Handler {
        viewer_id: options.viewer_id.clone(),
        gather_complete_tx,
        state: Arc::clone(&state),
        stats: Arc::clone(&stats),
        on_state,
    });

    let runtime = webrtc::runtime::default_runtime()
        .ok_or_else(|| "拿不到 webrtc 运行时".to_string())?;

    let ssrc = rand::random::<u32>();
    let track: Arc<TrackLocalStaticSample> = Arc::new(
        TrackLocalStaticSample::new(
            Instant::now(),
            MediaStreamTrack::new(
                options.stream_id.clone(),
                // track id 必须全局唯一：视频轨与音频轨用同一个 id 会在 SDP 里产生
                // 两条一模一样的 a=msid，浏览器 setRemoteDescription 直接报
                // 「Duplicate a=msid lines detected」（实测复现）。
                format!("{}-video", options.viewer_id),
                "video".to_owned(),
                RtpCodecKind::Video,
                vec![RTCRtpEncodingParameters {
                    rtp_coding_parameters: RTCRtpCodingParameters {
                        ssrc: Some(ssrc),
                        ..Default::default()
                    },
                    codec: video_codec,
                    ..Default::default()
                }],
            ),
        )
        .map_err(|e| format!("创建视频轨失败：{e}"))?,
    );

    let pc = PeerConnectionBuilder::new()
        .with_configuration(config)
        .with_media_engine(media_engine)
        .with_interceptor_registry(registry)
        .with_handler(handler)
        .with_runtime(runtime)
        .with_udp_addrs(vec!["0.0.0.0:0".to_owned()])
        .build()
        .await
        .map_err(|e| format!("创建 PeerConnection 失败：{e}"))?;
    let pc: Arc<dyn PeerConnection> = Arc::new(pc);

    pc.add_track(Arc::clone(&track) as Arc<dyn TrackLocal>)
        .await
        .map_err(|e| format!("挂载视频轨失败：{e}"))?;

    let mut tasks = Vec::with_capacity(2);
    tasks.push(spawn_sender(
        Arc::clone(&track),
        ssrc,
        Arc::clone(&options.fps),
        frames,
        Arc::clone(&stats),
        Arc::clone(&state),
    ));

    // 音频轨要在建 offer 之前挂上，否则 SDP 里没有音频 m 行。
    if let (Some(codec), Some(audio)) = (audio_codec, options.audio) {
        let audio_ssrc = rand::random::<u32>();
        let audio_track: Arc<TrackLocalStaticSample> = Arc::new(
            TrackLocalStaticSample::new(
                Instant::now(),
                MediaStreamTrack::new(
                    options.stream_id.clone(),
                    format!("{}-audio", options.viewer_id),
                    "audio".to_owned(),
                    RtpCodecKind::Audio,
                    vec![RTCRtpEncodingParameters {
                        rtp_coding_parameters: RTCRtpCodingParameters {
                            ssrc: Some(audio_ssrc),
                            ..Default::default()
                        },
                        codec,
                        ..Default::default()
                    }],
                ),
            )
            .map_err(|e| format!("创建音频轨失败：{e}"))?,
        );
        pc.add_track(Arc::clone(&audio_track) as Arc<dyn TrackLocal>)
            .await
            .map_err(|e| format!("挂载音频轨失败：{e}"))?;
        tasks.push(spawn_audio_sender(
            audio_track,
            audio_ssrc,
            audio,
            Arc::clone(&stats),
        ));
    }

    let offer = pc
        .create_offer(None)
        .await
        .map_err(|e| format!("创建 offer 失败：{e}"))?;
    pc.set_local_description(offer)
        .await
        .map_err(|e| format!("设置本地描述失败：{e}"))?;

    // 等 ICE 收集完成再取 SDP：一条消息带全所有候选，前端不用管 trickle。
    let _ = tokio::time::timeout(Duration::from_secs(5), gather_complete_rx.recv()).await;
    let local = pc
        .local_description()
        .await
        .ok_or_else(|| "没有本地描述".to_string())?;
    let sdp = local.sdp;

    Ok((
        Viewer {
            id: options.viewer_id,
            pc,
            tasks,
            stats,
        },
        sdp,
    ))
}

/// 把观众的 answer 落地。
pub async fn apply_answer(viewer: &Viewer, sdp: &str) -> Result<(), String> {
    let answer: RTCSessionDescription = serde_json::from_str(
        &serde_json::json!({ "type": "answer", "sdp": sdp }).to_string(),
    )
    .map_err(|e| format!("answer 解析失败：{e}"))?;
    viewer
        .pc
        .set_remote_description(answer)
        .await
        .map_err(|e| format!("应用 answer 失败：{e}"))
}

/// 灌入观众发来的 ICE 候选。
pub async fn add_ice_candidate(viewer: &Viewer, candidate: serde_json::Value) -> Result<(), String> {
    let init: RTCIceCandidateInit =
        serde_json::from_value(candidate).map_err(|e| format!("候选解析失败：{e}"))?;
    viewer
        .pc
        .add_ice_candidate(init)
        .await
        .map_err(|e| format!("添加候选失败：{e}"))
}

/// 每个观众一个发送任务：订阅广播的码流，写进自己的轨。
///
/// 用 `broadcast` 而不是 `mpsc`：同一份码流要发给所有观众，
/// 每个观众只在自己这里做 packetize。
fn spawn_sender(
    track: Arc<TrackLocalStaticSample>,
    ssrc: u32,
    fps: Arc<AtomicU32>,
    mut frames: tokio::sync::broadcast::Receiver<FramePayload>,
    stats: Arc<Mutex<ViewerStats>>,
    state: Arc<Mutex<ViewerState>>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut packet_timestamp = 0u32;
        loop {
            let frame = match frames.recv().await {
                Ok(frame) => frame,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    // 观众跟不上（比如网络卡住）：丢帧继续，不能让整条流断掉。
                    continue;
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            };
            if *state.lock().unwrap() == ViewerState::Closed {
                break;
            }
            // 帧率可能被热切换，每帧读一次；时间戳步长跟着变。
            let fps = fps.load(Ordering::Relaxed).max(1);
            let sample = Sample {
                data: frame.data.clone(),
                timestamp: Instant::now(),
                duration: Duration::from_micros(1_000_000 / fps as u64),
                packet_timestamp,
                prev_dropped_packets: 0,
                prev_padding_packets: 0,
            };
            if track
                .write_sample(ssrc, PAYLOAD_TYPE, &sample, &[])
                .await
                .is_err()
            {
                break;
            }
            packet_timestamp = packet_timestamp.wrapping_add(CLOCK_RATE / fps);
            let mut guard = stats.lock().unwrap();
            guard.frames_sent += 1;
            guard.bytes_sent += frame.data.len() as u64;
        }
    })
}

/// 音频发送任务：与视频同一套模型，只是时钟与帧长固定。
fn spawn_audio_sender(
    track: Arc<TrackLocalStaticSample>,
    ssrc: u32,
    mut audio: tokio::sync::broadcast::Receiver<AudioPayload>,
    stats: Arc<Mutex<ViewerStats>>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let frame_duration = Duration::from_millis(AUDIO_FRAME_MS as u64);
        let samples_per_frame = AUDIO_CLOCK_RATE * AUDIO_FRAME_MS / 1000;
        let mut packet_timestamp = 0u32;
        loop {
            let payload = match audio.recv().await {
                Ok(payload) => payload,
                // 音频丢包比视频更不能容忍，但 broadcast 只能丢旧帧；宁可少发也不要断流。
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            };
            let sample = Sample {
                data: payload.data.clone(),
                timestamp: Instant::now(),
                duration: frame_duration,
                packet_timestamp,
                prev_dropped_packets: 0,
                prev_padding_packets: 0,
            };
            if track
                .write_sample(ssrc, AUDIO_PAYLOAD_TYPE, &sample, &[])
                .await
                .is_err()
            {
                break;
            }
            packet_timestamp = packet_timestamp.wrapping_add(samples_per_frame);
            stats.lock().unwrap().audio_packets_sent += 1;
        }
    })
}

/// 共享的发送侧计数（所有观众合计）。
#[derive(Default)]
pub struct SharedCounters {
    pub frames: AtomicU64,
    pub bytes: AtomicU64,
    pub keyframes: AtomicU64,
    /// 采集线程写入的当前码率（bps）。
    pub bitrate: AtomicU32,
    /// 采集线程写入的编码耗时（微秒）。
    pub encode_us: AtomicU64,
    /// 采集线程写入的中转耗时（微秒）。
    pub transfer_us: AtomicU64,
    /// 桌面无变化导致超时的次数。
    pub timeouts: AtomicU64,
    /// 采集链路重建次数（切换画质档位 / 分辨率变化后恢复）。
    pub rebuilds: AtomicU64,
}

impl SharedCounters {
    pub fn snapshot(&self, elapsed: Duration) -> SharedSnapshot {
        let frames = self.frames.load(Ordering::Relaxed);
        let bytes = self.bytes.load(Ordering::Relaxed);
        let secs = elapsed.as_secs_f64().max(0.001);
        SharedSnapshot {
            frames,
            fps: frames as f64 / secs,
            bitrate_mbps: bytes as f64 * 8.0 / secs / 1e6,
            keyframes: self.keyframes.load(Ordering::Relaxed),
            encode_ms: self.encode_us.load(Ordering::Relaxed) as f64 / 1000.0,
            transfer_ms: self.transfer_us.load(Ordering::Relaxed) as f64 / 1000.0,
            timeouts: self.timeouts.load(Ordering::Relaxed),
            rebuilds: self.rebuilds.load(Ordering::Relaxed),
        }
    }
}

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedSnapshot {
    pub frames: u64,
    pub fps: f64,
    pub bitrate_mbps: f64,
    pub keyframes: u64,
    pub encode_ms: f64,
    pub transfer_ms: f64,
    pub timeouts: u64,
    pub rebuilds: u64,
}
