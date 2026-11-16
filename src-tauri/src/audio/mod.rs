//! 语音采集服务：采集 → 处理链 → 门控 → Opus → `Client::send_voice`。
//!
//! 线程模型：一个后台线程独占采集设备与编码器；前端通过命令通道下发配置，
//! 通过 `push_frame` 注入 WebView 采集的 PCM，通过 `Arc<Mutex<AudioStats>>` 读状态。
//! 发包在锁外进行（`send_voice` 会拿协议核的锁）。

pub mod capture;
pub mod config;
pub mod encode;
pub mod gate;
pub mod process;
pub mod stats;

use std::path::PathBuf;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::json;
use tauri::{AppHandle, Emitter};
use tsclient_rs::Client as VoiceClient;

use capture::webview::WebviewInput;
use capture::{volc::VolcCapture, webview::WebviewCapture, Capture, DeviceInfo, Frame};
pub use config::AudioConfig;
use encode::Encoder;
use gate::{GateConfig, GateMode, VoiceGate};
use process::filters::{HighPass, NoiseGate};
use process::noop::NoopProcessor;
use process::Chain;
pub use stats::{AudioStats, AudioStatus};

pub use capture::DeviceInfo as AudioDevice;

const BACKEND_UNKNOWN: u8 = 0;
const BACKEND_VOLC: u8 = 1;
const BACKEND_WEBVIEW: u8 = 2;

#[cfg(target_os = "windows")]
#[allow(non_snake_case)]
#[link(name = "winmm")]
extern "system" {
    fn timeBeginPeriod(period: u32) -> u32;
}

enum Command {
    Config(Box<AudioConfig>),
    Ptt(bool),
    Client(Option<Arc<VoiceClient>>),
    ListDevices(SyncSender<Result<Vec<DeviceInfo>, String>>),
    Status(SyncSender<AudioStatus>),
}

pub struct AudioService {
    tx: SyncSender<Command>,
    stats: Arc<Mutex<AudioStats>>,
    webview: Arc<WebviewInput>,
    backend: Arc<AtomicU8>,
    resource_dir: Option<PathBuf>,
}

impl AudioService {
    pub fn start(app: AppHandle, resource_dir: Option<PathBuf>) -> Self {
        let stats = Arc::new(Mutex::new(AudioStats::default()));
        let webview = Arc::new(WebviewInput::default());
        let backend = Arc::new(AtomicU8::new(BACKEND_UNKNOWN));
        let (tx, rx) = sync_channel::<Command>(64);
        let state = EngineState {
            app,
            stats: stats.clone(),
            webview: webview.clone(),
            backend: backend.clone(),
            resource_dir: resource_dir.clone(),
            config: AudioConfig::default(),
            client: None,
            capture: None,
            chain: Chain::new(),
            gate: VoiceGate::new(GateConfig::default()),
            encoder: None,
            active_backend: String::new(),
            fallback: false,
            error: None,
            frames: 0,
            last_stats: Instant::now() - Duration::from_secs(1),
            last_activity: None,
            activity_open: false,
            running: false,
        };
        let _ = thread::Builder::new()
            .name("rayspeak-audio".to_string())
            .spawn(move || {
                #[cfg(target_os = "windows")]
                unsafe {
                    timeBeginPeriod(1);
                }
                state.run(rx);
            });
        Self {
            tx,
            stats,
            webview,
            backend,
            resource_dir,
        }
    }

    pub fn apply_config(&self, config: AudioConfig) {
        self.send(Command::Config(Box::new(config)));
    }

    pub fn set_ptt(&self, active: bool) {
        self.send(Command::Ptt(active));
    }

    pub fn set_client(&self, client: Option<Arc<VoiceClient>>) {
        self.send(Command::Client(client));
    }

    /// WebView 采集帧注入；只有实际后端为 webview 时才接受。
    pub fn push_frame(&self, pcm: Vec<f32>) {
        if self.backend.load(Ordering::Relaxed) == BACKEND_WEBVIEW {
            self.webview.push(&pcm);
        }
    }

    pub fn snapshot(&self) -> AudioStats {
        self.stats
            .lock()
            .map(|stats| stats.clone())
            .unwrap_or_default()
    }

    pub fn list_devices(&self) -> Result<Vec<DeviceInfo>, String> {
        let (tx, rx) = sync_channel(1);
        self.send(Command::ListDevices(tx));
        rx.recv_timeout(Duration::from_secs(3))
            .map_err(|_| "采集设备枚举超时".to_string())?
    }

    pub fn status(&self) -> AudioStatus {
        let (tx, rx) = sync_channel(1);
        self.send(Command::Status(tx));
        match rx.recv_timeout(Duration::from_secs(2)) {
            Ok(status) => status,
            Err(_) => AudioStatus {
                backend: String::new(),
                fallback: false,
                error: Some("音频服务无响应".to_string()),
                volc: crate::audio_volc::status(self.resource_dir.as_deref()),
            },
        }
    }

    fn send(&self, command: Command) {
        // 命令队列只有 64 个槽；满了就阻塞一拍，绝不丢配置。
        if let Err(error) = self.tx.try_send(command) {
            let _ = self.tx.send(match error {
                std::sync::mpsc::TrySendError::Full(command) => command,
                std::sync::mpsc::TrySendError::Disconnected(_) => return,
            });
        }
    }
}

enum ActiveCapture {
    Volc(VolcCapture),
    Webview(WebviewCapture),
}

impl Capture for ActiveCapture {
    fn start(&mut self) -> Result<(), String> {
        match self {
            ActiveCapture::Volc(capture) => capture.start(),
            ActiveCapture::Webview(capture) => capture.start(),
        }
    }

    fn stop(&mut self) {
        match self {
            ActiveCapture::Volc(capture) => capture.stop(),
            ActiveCapture::Webview(capture) => capture.stop(),
        }
    }

    fn devices(&mut self) -> Result<Vec<DeviceInfo>, String> {
        match self {
            ActiveCapture::Volc(capture) => capture.devices(),
            ActiveCapture::Webview(capture) => capture.devices(),
        }
    }

    fn select_device(&mut self, id: &str) -> Result<(), String> {
        match self {
            ActiveCapture::Volc(capture) => capture.select_device(id),
            ActiveCapture::Webview(capture) => capture.select_device(id),
        }
    }

    fn set_gain(&mut self, gain: f32) {
        match self {
            ActiveCapture::Volc(capture) => capture.set_gain(gain),
            ActiveCapture::Webview(capture) => capture.set_gain(gain),
        }
    }

    fn poll(&mut self, timeout: Duration) -> Option<Frame> {
        match self {
            ActiveCapture::Volc(capture) => capture.poll(timeout),
            ActiveCapture::Webview(capture) => capture.poll(timeout),
        }
    }

    fn overruns(&self) -> u64 {
        match self {
            ActiveCapture::Volc(capture) => capture.overruns(),
            ActiveCapture::Webview(capture) => capture.overruns(),
        }
    }
}

struct EngineState {
    app: AppHandle,
    stats: Arc<Mutex<AudioStats>>,
    webview: Arc<WebviewInput>,
    backend: Arc<AtomicU8>,
    resource_dir: Option<PathBuf>,
    config: AudioConfig,
    client: Option<Arc<VoiceClient>>,
    capture: Option<ActiveCapture>,
    chain: Chain,
    gate: VoiceGate,
    encoder: Option<Encoder>,
    active_backend: String,
    fallback: bool,
    error: Option<String>,
    frames: u64,
    last_stats: Instant,
    last_activity: Option<Instant>,
    activity_open: bool,
    running: bool,
}

impl EngineState {
    fn run(mut self, rx: Receiver<Command>) {
        loop {
            if self.running {
                self.tick();
                loop {
                    match rx.try_recv() {
                        Ok(command) => self.handle(command),
                        Err(TryRecvError::Empty) => break,
                        Err(TryRecvError::Disconnected) => return,
                    }
                }
                continue;
            }
            match rx.recv_timeout(Duration::from_millis(200)) {
                Ok(command) => self.handle(command),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
            }
        }
    }

    fn handle(&mut self, command: Command) {
        match command {
            Command::Config(config) => self.apply_config(*config),
            Command::Ptt(active) => self.gate.set_ptt(active),
            Command::Client(client) => {
                self.client = client;
                if self.client.is_none() {
                    self.teardown();
                }
            }
            Command::ListDevices(reply) => {
                let _ = reply.send(self.list_devices());
            }
            Command::Status(reply) => {
                let _ = reply.send(AudioStatus {
                    backend: self.active_backend.clone(),
                    fallback: self.fallback,
                    error: self.error.clone(),
                    volc: crate::audio_volc::status(self.resource_dir.as_deref()),
                });
            }
        }
    }

    fn list_devices(&mut self) -> Result<Vec<DeviceInfo>, String> {
        if let Some(ActiveCapture::Volc(capture)) = self.capture.as_mut() {
            return capture.devices();
        }
        // 没有活动采集时临时建一个引擎；若当前回退在 webview，也仍然列出火山设备，
        // 方便用户改选后重新尝试。
        capture::volc_devices(self.resource_dir.as_deref())
    }

    fn apply_config(&mut self, config: AudioConfig) {
        let config = config.normalize();
        let previous = std::mem::replace(&mut self.config, config);
        self.gate.set_muted(self.config.input_muted);

        if !self.config.mic_enabled {
            self.teardown();
            return;
        }

        let backend_changed = previous.capture_backend != self.config.capture_backend;
        let device_changed = previous.input_device != self.config.input_device;
        let gain_changed = (previous.input_volume - self.config.input_volume).abs() > 0.001;
        let encoder_changed = previous.music_mode != self.config.music_mode
            || previous.stereo != self.config.stereo
            || previous.bitrate != self.config.bitrate
            || previous.frame_size != self.config.frame_size;
        let gate_changed = previous.input_mode != self.config.input_mode
            || (previous.vad_threshold - self.config.vad_threshold).abs() > 0.001
            || previous.voice_hold_ms != self.config.voice_hold_ms
            || previous.preroll_ms != self.config.preroll_ms;
        let chain_changed = previous.high_pass != self.config.high_pass
            || previous.noise_suppressor != self.config.noise_suppressor
            || (previous.gate_depth - self.config.gate_depth).abs() > 0.001;
        let ans_changed = previous.ans_mode != self.config.ans_mode;

        if self.capture.is_none() || backend_changed || device_changed {
            self.rebuild_capture();
        } else {
            if gain_changed {
                if let Some(capture) = self.capture.as_mut() {
                    capture.set_gain(self.config.input_volume);
                }
            }
            if ans_changed {
                if let Some(ActiveCapture::Volc(capture)) = self.capture.as_mut() {
                    let _ = capture.set_ans(self.config.ans_mode);
                }
            }
        }
        if encoder_changed || self.encoder.is_none() {
            self.encoder = Encoder::new(&self.config).ok();
        }
        if chain_changed || self.chain.names().is_empty() {
            self.chain = self.build_chain();
        }
        if gate_changed {
            self.gate.configure(self.gate_config());
        }
        self.update_stats();
    }

    fn gate_config(&self) -> GateConfig {
        GateConfig {
            mode: GateMode::from_str(&self.config.input_mode),
            threshold_db: self.config.vad_threshold,
            hold_ms: self.config.voice_hold_ms,
            preroll_frames: (self.config.preroll_ms / 20) as usize,
        }
    }

    fn build_chain(&self) -> Chain {
        let mut chain = Chain::new();
        if self.config.high_pass {
            chain.push(Box::new(HighPass::new()));
        }
        // 火山链路：AINS 已处理降噪，不再叠加本地噪声门。
        if self.config.capture_backend == "webview"
            && self.config.noise_suppressor == "gate"
        {
            chain.push(Box::new(NoiseGate::new(
                self.config.vad_threshold,
                self.config.gate_depth,
            )));
        }
        if self.config.capture_backend != "webview" {
            chain.push(Box::new(NoopProcessor));
        }
        chain
    }

    fn rebuild_capture(&mut self) {
        if let Some(mut capture) = self.capture.take() {
            capture.stop();
        }
        self.encoder = None;
        self.gate.reset();
        self.webview.clear();

        let device = self.config.input_device.clone();
        if self.config.capture_backend == "volc" {
            let mut capture = VolcCapture::new(self.resource_dir.as_deref());
            let mut ready = true;
            if let Some(device) = device.as_deref() {
                if let Err(error) = capture.select_device(device) {
                    ready = false;
                    self.report_fallback(error);
                }
            }
            if ready && self.config.input_volume != 1.0 {
                capture.set_gain(self.config.input_volume);
            }
            if ready {
                let _ = capture.set_ans(self.config.ans_mode);
                match capture.start() {
                    Ok(()) => {
                        self.capture = Some(ActiveCapture::Volc(capture));
                        self.enter_backend("volc", false, None);
                    }
                    Err(error) => {
                        self.report_fallback(error);
                        self.start_webview();
                    }
                }
            } else {
                self.start_webview();
            }
        } else {
            self.start_webview();
        }
        self.gate.configure(self.gate_config());
        self.chain = self.build_chain();
        self.encoder = Encoder::new(&self.config).ok();
        self.running = self.capture.is_some();
        self.update_stats();
    }

    fn start_webview(&mut self) {
        let mut capture = WebviewCapture::new(self.webview.clone());
        capture.set_gain(self.config.input_volume);
        match capture.start() {
            Ok(()) => {
                self.capture = Some(ActiveCapture::Webview(capture));
            }
            Err(error) => {
                self.error = Some(error);
                self.capture = None;
            }
        }
    }

    fn report_fallback(&mut self, error: String) {
        self.fallback = true;
        self.error = Some(error.clone());
        self.enter_backend("webview", true, Some(error));
    }

    fn enter_backend(&mut self, name: &str, fallback: bool, error: Option<String>) {
        self.active_backend = name.to_string();
        self.fallback = fallback;
        self.error = error.clone();
        self.backend.store(
            if name == "volc" {
                BACKEND_VOLC
            } else {
                BACKEND_WEBVIEW
            },
            Ordering::Relaxed,
        );
        let _ = self.app.emit(
            "ts://audio-backend",
            json!({ "backend": name, "fallback": fallback, "error": error }),
        );
    }

    fn teardown(&mut self) {
        if let Some(mut capture) = self.capture.take() {
            capture.stop();
        }
        self.running = false;
        self.encoder = None;
        self.gate.reset();
        self.gate.set_muted(true);
        self.webview.clear();
        self.update_stats();
    }

    fn tick(&mut self) {
        let Some(capture) = self.capture.as_mut() else {
            self.running = false;
            return;
        };
        let Some(frame) = capture.poll(Duration::from_millis(20)) else {
            self.maybe_update_stats();
            return;
        };

        let mut frame = frame;
        self.chain.process(&mut frame);

        let now = Instant::now();
        let (open, output) = self.gate.apply(frame, now);
        if let Some(frame) = output {
            let mut packets: Vec<(Vec<u8>, i32)> = Vec::new();
            if let Some(encoder) = self.encoder.as_mut() {
                let codec = encoder.codec();
                packets.extend(encoder.feed(&frame.pcm).into_iter().map(|packet| (packet, codec)));
                if !open {
                    packets.extend(encoder.flush().into_iter().map(|packet| (packet, codec)));
                }
            }
            for (packet, codec) in packets {
                self.send_packet(packet, codec);
            }
        }
        self.emit_activity(open, now);
        self.maybe_update_stats();
    }

    fn send_packet(&mut self, packet: Vec<u8>, codec: i32) {
        if packet.is_empty() {
            return;
        }
        if let Some(client) = self.client.as_ref() {
            client.send_voice(packet, codec);
            self.frames += 1;
        }
    }

    fn emit_activity(&mut self, open: bool, now: Instant) {
        let heartbeat = self
            .last_activity
            .map(|stamp| now.duration_since(stamp) > Duration::from_millis(400))
            .unwrap_or(true);
        if open != self.activity_open || (open && heartbeat) {
            self.last_activity = Some(now);
            self.activity_open = open;
            let _ = self.app.emit(
                "ts://mic-activity",
                json!({ "talking": open, "levelDb": self.gate.level_db() }),
            );
        }
    }

    fn maybe_update_stats(&mut self) {
        if self.last_stats.elapsed() < Duration::from_millis(500) {
            return;
        }
        self.update_stats();
    }

    fn update_stats(&mut self) {
        self.last_stats = Instant::now();
        let overruns = self
            .capture
            .as_ref()
            .map(|capture| capture.overruns())
            .unwrap_or(0);
        let (device, active) = match self.capture.as_ref() {
            Some(ActiveCapture::Volc(capture)) => (capture.device(), capture.is_running()),
            Some(ActiveCapture::Webview(_)) => (self.config.input_device.clone(), true),
            None => (self.config.input_device.clone(), false),
        };
        if let Ok(mut stats) = self.stats.lock() {
            stats.mic_active = active;
            stats.mic_device = device;
            stats.mic_rate = if active { capture::RATE } else { 0 };
            stats.mic_level_db = if active { self.gate.level_db() } else { -90.0 };
            stats.mic_gate = self.gate.is_open();
            stats.mic_frames = self.frames;
            stats.mic_overruns = overruns;
            stats.backend = self.active_backend.clone();
            stats.ans_mode = if self.active_backend == "volc" {
                self.config.ans_mode
            } else {
                0
            };
        }
    }
}
