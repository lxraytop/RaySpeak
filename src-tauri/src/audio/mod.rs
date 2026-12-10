//! 语音采集服务：veRTC 采集 → 处理链 → 门控 → Opus → `Client::send_voice`。
//!
//! 线程模型：一个后台线程独占采集设备与编码器；前端通过命令通道下发配置，
//! 通过 `Arc<Mutex<AudioStats>>` 读状态。发包在锁外进行（`send_voice` 会拿协议核的锁）。

pub mod appshare;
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

use appshare::{AppCapture, AppShareStatus, AppTarget};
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

/// 侧链闪避：说话时音乐压到约 -10 dB，说完再抬回来。
const DUCK_GAIN: f32 = 0.32;
/// 触发阈值（dBFS，门控之前的麦克风电平）
const DUCK_THRESHOLD_DB: f32 = -42.0;
const DUCK_ATTACK_SECONDS: f32 = 0.015;
const DUCK_RELEASE_SECONDS: f32 = 0.45;

#[cfg(target_os = "windows")]
#[allow(non_snake_case)]
#[link(name = "winmm")]
extern "system" {
    fn timeBeginPeriod(period: u32) -> u32;
}

/// 抬一档线程优先级：采集/编码线程被系统抢走超过 20 ms，就是一次可闻的掉帧。
#[cfg(target_os = "windows")]
fn boost_thread_priority() {
    use windows::Win32::System::Threading::{
        GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_HIGHEST,
    };
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
    }
}

#[cfg(not(target_os = "windows"))]
fn boost_thread_priority() {}

enum Command {
    Config(Box<AudioConfig>),
    Ptt(bool),
    Monitor(bool),
    Client(Option<Arc<VoiceClient>>),
    ListDevices(SyncSender<Result<Vec<DeviceInfo>, String>>),
    Status(SyncSender<AudioStatus>),
    /// 开始共享应用音频；`pid = None` 表示全系统（排除 RaySpeak 自身）
    ShareStart {
        pid: Option<u32>,
        name: String,
        reply: SyncSender<Result<(), String>>,
    },
    ShareStop,
    ShareVolume(f32),
    ShareStatus(SyncSender<AppShareStatus>),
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
            share: None,
            share_name: String::new(),
            share_volume: 1.0,
            share_level_db: -90.0,
            share_frames: 0,
            share_underruns: 0,
            share_last_data: None,
            share_error: None,
            share_buf: Vec::new(),
            tick_ms: 0.0,
            duck_gain: 1.0,
            duck_hold: 0,
        };
        let _ = thread::Builder::new()
            .name("rayspeak-audio".to_string())
            .spawn(move || {
                #[cfg(target_os = "windows")]
                unsafe {
                    timeBeginPeriod(1);
                }
                boost_thread_priority();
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

    /// 可共享的应用列表：只列当前正在出声的音频会话。
    /// 在独立线程里做 COM 枚举，不占用音频引擎线程。
    pub fn share_targets(&self) -> Result<Vec<AppTarget>, String> {
        appshare::list_targets()
    }

    pub fn start_share(&self, pid: Option<u32>, name: String) -> Result<(), String> {
        let (tx, rx) = sync_channel(1);
        self.send(Command::ShareStart {
            pid,
            name,
            reply: tx,
        });
        // 引擎线程要等 WASAPI 激活完成（通常 <200 ms），超时按失败处理。
        rx.recv_timeout(Duration::from_secs(6))
            .map_err(|_| "应用音频启动超时，音频引擎无响应".to_string())?
    }

    pub fn stop_share(&self) {
        self.send(Command::ShareStop);
    }

    pub fn set_share_volume(&self, volume: f32) {
        self.send(Command::ShareVolume(volume));
    }

    pub fn share_status(&self) -> AppShareStatus {
        let (tx, rx) = sync_channel(1);
        self.send(Command::ShareStatus(tx));
        match rx.recv_timeout(Duration::from_secs(2)) {
            Ok(status) => status,
            Err(_) => AppShareStatus {
                error: Some("音频服务无响应".to_string()),
                ..AppShareStatus::default()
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
    /// 应用音频共享（与麦克风共用同一条 Opus 上行）
    share: Option<AppCapture>,
    share_name: String,
    /// 0.0..1.5
    share_volume: f32,
    share_level_db: f32,
    share_frames: u64,
    share_underruns: u64,
    share_last_data: Option<Instant>,
    share_error: Option<String>,
    /// 复用的混音暂存区，避免每 20 ms 分配一次
    share_buf: Vec<f32>,
    /// 每帧处理耗时（毫秒，指数平滑）：混音 + 编码，超出 20 就会掉帧
    tick_ms: f32,
    /// 当前侧链闪避增益（1.0 = 不压）
    duck_gain: f32,
    /// 连续超过闪避阈值的帧数（0..3），用来给闪避去抖
    duck_hold: u8,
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
            Command::ShareStart { pid, name, reply } => {
                let _ = reply.send(self.start_share(pid, name));
            }
            Command::ShareStop => {
                self.stop_share();
            }
            Command::ShareVolume(volume) => {
                self.share_volume = volume.clamp(0.0, 1.5);
            }
            Command::ShareStatus(reply) => {
                let _ = reply.send(self.share_status());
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
            self.encoder = Encoder::new(&self.encoder_config()).ok();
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
        self.encoder = Encoder::new(&self.encoder_config()).ok();
        self.running = self.capture.is_some();
        self.update_stats();
    }

    /// 共享期间的编码参数。
    ///
    /// **不改 codec**。早期版本在共享时强制切到 codec 5（音乐，立体声、≥96 kb/s），
    /// 副作用很大：中途换 codec 会让对端重建解码器；96 kb/s 在多数频道里没有带宽
    /// 余量，一旦丢包就是成片的断续——实测「指标全绿但基本听不了」。
    /// 现在只保证不低于 64 kb/s 的底噪，其余完全沿用用户自己的语音设置；
    /// 想要立体声/更高码率，用户可以在「输入方式」里自己开音乐模式（那是显式选择）。
    fn encoder_config(&self) -> AudioConfig {
        let mut config = self.config.clone();
        if self.share.is_some() {
            config.bitrate = config.bitrate.max(64);
        }
        config
    }

    fn start_share(&mut self, pid: Option<u32>, name: String) -> Result<(), String> {
        if !self.running {
            // 上行链路是混音的前提：没有采集线程就没有 20 ms 的发送节拍。
            return Err("请先启用麦克风采集（需要活跃的语音上行链路）".to_string());
        }
        self.stop_share();
        self.share_error = None;
        match AppCapture::start(pid) {
            Ok(capture) => {
                self.share = Some(capture);
                self.share_name = name;
                self.share_frames = 0;
                self.share_underruns = 0;
                self.share_level_db = -90.0;
                // 以「启动时刻」为起点算静默时长：目标一直不出声时
                // 2 秒后就能提示，而不是永远显示 -90 dBFS 没有任何解释。
                self.share_last_data = Some(Instant::now());
                self.duck_gain = 1.0;
                // 编码器不再因为「开始共享」而重建：参数没变，重建只会丢掉
                // 半帧缓冲，在起播处留下一小段空隙。
                self.emit_share("started", Some(self.share_name.clone()));
                Ok(())
            }
            Err(error) => {
                self.share_error = Some(error.clone());
                self.emit_share("error", Some(error.clone()));
                Err(error)
            }
        }
    }

    fn stop_share(&mut self) {
        let Some(mut capture) = self.share.take() else {
            return;
        };
        capture.stop();
        self.share_name.clear();
        self.share_level_db = -90.0;
        self.share_last_data = None;
        self.duck_gain = 1.0;
        self.emit_share("stopped", None);
    }

    fn share_idle_ms(&self) -> u64 {
        if self.share.is_none() {
            return 0;
        }
        self.share_last_data
            .map(|stamp| stamp.elapsed().as_millis().min(u64::MAX as u128) as u64)
            .unwrap_or(60_000)
    }

    fn share_status(&self) -> AppShareStatus {
        AppShareStatus {
            running: self.share.is_some(),
            name: self.share_name.clone(),
            pid: self.share.as_ref().and_then(|capture| capture.pid()),
            volume: self.share_volume,
            level_db: self.share_level_db,
            frames: self.share_frames,
            underruns: self.share_underruns,
            idle_ms: self.share_idle_ms(),
            codec: self
                .encoder
                .as_ref()
                .map(|encoder| encoder.codec())
                .unwrap_or_else(|| self.encoder_config().codec()),
            tick_ms: self.tick_ms,
            buffered_ms: self
                .share
                .as_ref()
                .map(|capture| capture.buffered() as f32 / (capture::RATE as f32 / 1000.0))
                .unwrap_or(0.0),
            error: self.share_error.clone(),
            hint: self.share_hint(),
        }
    }

    /// 采集不到声音不是错误（应用暂停/静音都是正常状态），但要让用户知道
    /// 「为什么对方听不见」，并且给出能自己动手查的方向。
    fn share_hint(&self) -> Option<String> {
        if self.share.is_none() {
            return None;
        }
        let idle = self.share_idle_ms();
        let level = self.share_level_db;
        if idle > 8000 {
            Some(format!(
                "目标应用已 8 秒几乎没有声音（捕获电平 {level:.0} dBFS）。先用「整个系统」\
                 对比一下：如果整个系统有声音，是这个应用单独采集不到；如果没有，说明应用\
                 本身没在出声、被静音，或用了独占/ASIO 输出"
            ))
        } else if idle > 1500 {
            Some(format!(
                "目标应用几乎没有声音（捕获电平 {level:.0} dBFS）：检查应用自身音量、\
                 Windows 音量合成器里该应用的音量，以及是否切换了播放设备"
            ))
        } else {
            None
        }
    }

    /// 把应用音频混进当前 20 ms 帧。混音在门控之前，音乐才会被算作「有效信号」
    /// 并持续发送。
    ///
    /// 两个细节决定「好不好听」：
    /// - 说话时把音乐**侧链闪避**约 10 dB（逐样本平滑，没有增益台阶）。不闪避的话
    ///   人声 + 音乐一起进软限幅，听感就是又闷又糊的「电流声」。
    /// - 增益变化逐样本插值，任何一处增益台阶本身就是咔嗒声。
    fn mix_share(&mut self, frame: &mut capture::Frame) {
        let Some(share) = self.share.as_mut() else {
            return;
        };
        // 门控开闸时可能把预录帧拼在前面，应用音频只对应一帧的长度。
        let len = frame.pcm.len().min(capture::FRAME_SAMPLES);
        if len == 0 {
            return;
        }
        if self.share_buf.len() < len {
            self.share_buf.resize(len, 0.0);
        }
        share.read_mono(&mut self.share_buf[..len]);
        // 电平按「应用本身有多响」算：闪避和用户音量都不该让界面误报没有声音。
        let level = frame_level_db(&self.share_buf[..len]);

        let mic_level = frame_level_db(&frame.pcm[..len]);
        // 连续两帧（40 ms）超过阈值才算「在说话」：麦克风电平在阈值附近抖动时，
        // 逐帧切换会让音乐一直在 -10 dB 和 0 dB 之间跳，听起来像在打嗝。
        if mic_level > DUCK_THRESHOLD_DB {
            self.duck_hold = (self.duck_hold + 1).min(3);
        } else {
            self.duck_hold = 0;
        }
        let target = if self.duck_hold >= 2 { DUCK_GAIN } else { 1.0 };
        let step = if target < self.duck_gain {
            1.0 - (-1.0 / (DUCK_ATTACK_SECONDS * capture::RATE as f32)).exp()
        } else {
            1.0 - (-1.0 / (DUCK_RELEASE_SECONDS * capture::RATE as f32)).exp()
        };
        for sample in self.share_buf[..len].iter_mut() {
            self.duck_gain += (target - self.duck_gain) * step;
            *sample *= self.duck_gain;
        }

        mix_into(&mut frame.pcm[..len], &self.share_buf[..len], self.share_volume);
        // 峰值保持（每秒衰减 10 dB）：音乐是动态信号，瞬时 RMS 看不出「到底有没有声音」。
        self.share_level_db = level.max(self.share_level_db - 0.25).min(0.0);
        self.share_underruns = share.underruns();
        if level > -70.0 {
            self.share_last_data = Some(Instant::now());
        }
    }

    fn emit_share(&self, state: &str, detail: Option<String>) {
        let _ = self.app.emit(
            "ts://app-share",
            json!({
                "state": state,
                "target": self.share_name,
                "message": detail,
            }),
        );
    }

    fn teardown(&mut self) {
        // 断连 / 关闭麦克风时一并释放应用音频：虚拟回环设备和它的采集线程
        // 都不能留着，否则下次连接会拿到一个没有消费者的静音会话。
        self.stop_share();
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
        // 处理耗时要把「混音 + 门控 + 编码」都算进来：它就是每帧 20 ms 预算的
        // 实际占用，持续逼近 20 ms 就一定会掉帧（听感是咔嗒 / 断续）。
        let work_start = Instant::now();
        self.chain.process(&mut frame);
        let sharing = self.share.is_some();
        // 麦克风是否并入这一帧。共享期间整条流被强制常开（为了连续放音乐），
        // 但麦克风仍要守自己的规则：静音就不进，「按键说话」没按也不进——
        // 否则 PTT 用户一开始共享音乐，麦克风就变成常开了。
        let mic_live = !self.config.input_muted
            && (!sharing || self.config.input_mode != "ptt" || self.gate.ptt_active());
        if !mic_live {
            for sample in frame.pcm.iter_mut() {
                *sample = 0.0;
            }
        }
        if sharing {
            self.mix_share(&mut frame);
        }
        // 共享期间门控常开：音乐是连续信号，不能被 VAD / PTT 关掉；同时解除
        // muted，否则 GateMode::Open 下的静音会让整条上行停发。
        self.gate.set_force(sharing);
        self.gate.set_muted(self.config.input_muted && !sharing);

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
            if sharing {
                self.share_frames = self.share_frames.saturating_add(1);
            }
        }
        self.emit_activity(open, now);
        let elapsed = work_start.elapsed().as_secs_f32() * 1000.0;
        self.tick_ms = self.tick_ms * 0.9 + elapsed * 0.1;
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

/// 把应用音频按音量叠加进上行帧，返回叠加部分的 RMS 电平（dBFS）。
///
/// - 只叠加 `app` 覆盖到的样本：采集侧短帧时其余样本保持麦克风原样。
/// - **不做硬限幅**：编码前的 `limit()` 是软限幅（0.7 以上走 tanh），先
///   `clamp(-1, 1)` 等于在它前面加一层硬削波，反而制造「电流声」。
pub(crate) fn mix_into(pcm: &mut [f32], app: &[f32], gain: f32) -> f32 {
    let count = pcm.len().min(app.len());
    if count == 0 || gain <= 0.0 {
        return -90.0;
    }
    let mut energy = 0f64;
    for index in 0..count {
        let value = app[index] * gain;
        energy += (value as f64) * (value as f64);
        pcm[index] += value;
    }
    let rms = (energy / count as f64).sqrt() as f32;
    20.0 * rms.max(1e-5).log10()
}

#[cfg(test)]
mod tests {
    use super::*;

    // 应用音频与麦克风同时存在时按音量相加；限幅交给编码前的软限幅，
    // 这里保持线性叠加（硬 clamp 会在软限幅之前先制造削波失真）。
    #[test]
    fn mix_adds_share_with_gain() {
        let mut pcm = vec![0.5f32; 4];
        let level = mix_into(&mut pcm, &[0.25f32; 4], 1.0);
        assert!((pcm[0] - 0.75).abs() < 1e-6);
        assert!(level < 0.0 && level > -20.0);

        let mut pcm = vec![0.9f32; 2];
        mix_into(&mut pcm, &[0.9f32; 2], 1.0);
        assert!((pcm[0] - 1.8).abs() < 1e-6, "混音不做硬削波，交给软限幅");
    }

    // 采集侧短帧只覆盖前一段，剩余麦克风样本保持原样。
    #[test]
    fn mix_only_touches_covered_samples() {
        let mut pcm = vec![0.0f32; 4];
        let level = mix_into(&mut pcm, &[0.5f32, 0.5], 1.0);
        assert_eq!(pcm[0], 0.5);
        assert_eq!(pcm[2], 0.0);
        assert!(level.is_finite());
    }

    // 音量为 0（滑杆拉到 0）等于不发送应用音频。
    #[test]
    fn zero_gain_is_silent() {
        let mut pcm = vec![0.2f32; 3];
        let level = mix_into(&mut pcm, &[1.0f32; 3], 0.0);
        assert_eq!(pcm[0], 0.2);
        assert_eq!(level, -90.0);
    }
}
