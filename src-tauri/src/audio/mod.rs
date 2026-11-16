//! 语音采集服务：veRTC 采集 → 处理链 → 门控 → Opus → `Client::send_voice`。
//!
//! 线程模型：一个后台线程独占采集设备与编码器；前端通过命令通道下发配置，
//! 通过 `Arc<Mutex<AudioStats>>` 读状态。发包在锁外进行（`send_voice` 会拿协议核的锁）。

pub mod capture;
pub mod config;
pub mod encode;
pub mod gate;
pub mod process;
pub mod stats;

use std::path::PathBuf;
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::json;
use tauri::{AppHandle, Emitter};
use tsclient_rs::Client as VoiceClient;

use capture::volc::VolcCapture;
use capture::{Capture, DeviceInfo};
pub use config::AudioConfig;
use encode::Encoder;
use gate::{GateConfig, GateMode, VoiceGate};
use process::dfn::DfnProcessor;
use process::filters::HighPass;
use process::rnnoise::RnNoiseProcessor;
use process::{Chain, DenoiseParams};
pub use stats::{AudioStats, AudioStatus};

pub use capture::DeviceInfo as AudioDevice;

#[cfg(target_os = "windows")]
#[allow(non_snake_case)]
#[link(name = "winmm")]
extern "system" {
    fn timeBeginPeriod(period: u32) -> u32;
}

enum Command {
    Config(Box<AudioConfig>),
    Ptt(bool),
    Monitor(bool),
    Client(Option<Arc<VoiceClient>>),
    ListDevices(SyncSender<Result<Vec<DeviceInfo>, String>>),
    Status(SyncSender<AudioStatus>),
}

pub struct AudioService {
    tx: SyncSender<Command>,
    stats: Arc<Mutex<AudioStats>>,
    resource_dir: Option<PathBuf>,
}

impl AudioService {
    pub fn start(app: AppHandle, resource_dir: Option<PathBuf>) -> Self {
        let stats = Arc::new(Mutex::new(AudioStats::default()));
        let (tx, rx) = sync_channel::<Command>(64);
        let state = EngineState {
            app,
            stats: stats.clone(),
            resource_dir: resource_dir.clone(),
            config: AudioConfig::default(),
            client: None,
            capture: None,
            chain: Chain::new(),
            gate: VoiceGate::new(GateConfig::default()),
            encoder: None,
            monitor: false,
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
            resource_dir,
        }
    }

    pub fn apply_config(&self, config: AudioConfig) {
        self.send(Command::Config(Box::new(config)));
    }

    pub fn set_ptt(&self, active: bool) {
        self.send(Command::Ptt(active));
    }

    /// 自听/校准：把处理后的采集帧经 `ts://mic-monitor` 发给前端播放。
    pub fn set_monitor(&self, active: bool) {
        self.send(Command::Monitor(active));
    }

    pub fn set_client(&self, client: Option<Arc<VoiceClient>>) {
        self.send(Command::Client(client));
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

struct EngineState {
    app: AppHandle,
    stats: Arc<Mutex<AudioStats>>,
    resource_dir: Option<PathBuf>,
    config: AudioConfig,
    client: Option<Arc<VoiceClient>>,
    capture: Option<VolcCapture>,
    chain: Chain,
    gate: VoiceGate,
    encoder: Option<Encoder>,
    monitor: bool,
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
            Command::Monitor(active) => self.monitor = active,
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
                    error: self.error.clone(),
                    volc: crate::audio_volc::status(self.resource_dir.as_deref()),
                });
            }
        }
    }

    fn list_devices(&mut self) -> Result<Vec<DeviceInfo>, String> {
        if let Some(capture) = self.capture.as_mut() {
            return capture.devices();
        }
        // 没有活动采集时临时建一个引擎，方便用户改选设备后重新尝试。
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
            || previous.denoise != self.config.denoise
            || previous.music_mode != self.config.music_mode;

        if self.capture.is_none() || device_changed {
            self.rebuild_capture();
        } else if gain_changed {
            if let Some(capture) = self.capture.as_mut() {
                capture.set_gain(self.config.input_volume);
            }
        }
        if encoder_changed || self.encoder.is_none() {
            self.encoder = Encoder::new(&self.config).ok();
        }
        if chain_changed || self.chain.is_empty() {
            self.chain = self.build_chain();
        }
        self.chain.set_params(self.denoise_params());
        if gate_changed {
            self.gate.configure(self.gate_config());
        }
        self.update_stats();
    }

    fn denoise_params(&self) -> DenoiseParams {
        DenoiseParams {
            mix: self.config.denoise_mix,
            atten_db: self.config.dfn_atten_db,
            post_filter: self.config.dfn_post_filter,
        }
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
        // 音乐模式跳过语音降噪，避免把人声/乐器当成噪声压掉。
        if !self.config.music_mode {
            match self.config.denoise.as_str() {
                "rnnoise" => chain.push(Box::new(RnNoiseProcessor::new())),
                "dfn" => chain.push(Box::new(DfnProcessor::new())),
                _ => {}
            }
        }
        chain
    }

    fn rebuild_capture(&mut self) {
        if let Some(mut capture) = self.capture.take() {
            capture.stop();
        }
        self.encoder = None;
        self.gate.reset();
        self.error = None;

        let mut capture = VolcCapture::new(self.resource_dir.as_deref());
        let mut ready = true;
        if let Some(device) = self.config.input_device.as_deref() {
            if let Err(error) = capture.select_device(device) {
                ready = false;
                self.error = Some(error);
            }
        }
        if ready {
            capture.set_gain(self.config.input_volume);
            match capture.start() {
                Ok(()) => self.capture = Some(capture),
                Err(error) => self.error = Some(error),
            }
        }
        self.gate.configure(self.gate_config());
        self.chain = self.build_chain();
        self.encoder = Encoder::new(&self.config).ok();
        self.running = self.capture.is_some();
        self.update_stats();
    }

    fn teardown(&mut self) {
        if let Some(mut capture) = self.capture.take() {
            capture.stop();
        }
        self.running = false;
        self.encoder = None;
        self.gate.reset();
        self.gate.set_muted(true);
        self.error = None;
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
        if self.monitor {
            let mut bytes = Vec::with_capacity(frame.pcm.len() * 4);
            for sample in &frame.pcm {
                bytes.extend_from_slice(&sample.to_le_bytes());
            }
            let _ = self.app.emit(
                "ts://mic-monitor",
                json!({
                    "pcm": BASE64.encode(&bytes),
                    "levelDb": frame_level_db(&frame.pcm),
                }),
            );
        }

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
            Some(capture) => (capture.device(), capture.is_running()),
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
            stats.denoise = if self.config.music_mode {
                "off".to_string()
            } else {
                self.config.denoise.clone()
            };
            stats.error = self.error.clone();
        }
    }
}

/// 20 ms 帧的 RMS 电平，用于自听/校准（门控之前，未开闸也能看到底噪）。
fn frame_level_db(pcm: &[f32]) -> f32 {
    if pcm.is_empty() {
        return -90.0;
    }
    let energy: f64 = pcm.iter().map(|value| (*value as f64) * (*value as f64)).sum();
    let rms = (energy / pcm.len() as f64).sqrt() as f32;
    20.0 * rms.max(1e-5).log10()
}
