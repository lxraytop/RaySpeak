use serde::Deserialize;

fn default_backend() -> String {
    "volc".to_string()
}

fn default_gain() -> f32 {
    1.0
}

fn default_mode() -> String {
    "vad".to_string()
}

fn default_vad() -> f32 {
    -45.0
}

fn default_hold() -> u32 {
    300
}

fn default_bitrate() -> u32 {
    64
}

fn default_frame() -> u32 {
    20
}

fn default_true() -> bool {
    true
}

fn default_gate_depth() -> f32 {
    18.0
}

fn default_suppressor() -> String {
    "chromium".to_string()
}

fn default_ans() -> i32 {
    3
}

fn default_preroll() -> u32 {
    120
}

/// 后端采集配置。前端每次设置变化都会整体下发（不是增量补丁）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioConfig {
    #[serde(default)]
    pub mic_enabled: bool,
    /// volc | webview
    #[serde(default = "default_backend")]
    pub capture_backend: String,
    /// veRTC 设备 ID；空表示跟随系统默认
    #[serde(default)]
    pub input_device: Option<String>,
    /// 0.0..2.0，veRTC 侧映射为 0..200%
    #[serde(default = "default_gain")]
    pub input_volume: f32,
    #[serde(default)]
    pub input_muted: bool,
    /// vad | ptt | open
    #[serde(default = "default_mode")]
    pub input_mode: String,
    /// 已由前端合并「自动/手动」后的触发阈值（dBFS）
    #[serde(default = "default_vad")]
    pub vad_threshold: f32,
    #[serde(default = "default_hold")]
    pub voice_hold_ms: u32,
    #[serde(default = "default_bitrate")]
    pub bitrate: u32,
    #[serde(default = "default_frame")]
    pub frame_size: u32,
    #[serde(default)]
    pub music_mode: bool,
    #[serde(default)]
    pub stereo: bool,
    #[serde(default = "default_true")]
    pub high_pass: bool,
    #[serde(default = "default_gate_depth")]
    pub gate_depth: f32,
    /// WebView 采集的降噪：off / gate / chromium（chromium 由 getUserMedia 处理）
    #[serde(default = "default_suppressor")]
    pub noise_suppressor: String,
    /// veRTC 降噪档位：0 关闭 / 1 低 / 2 中 / 3 AI / 4 更高
    #[serde(default = "default_ans")]
    pub ans_mode: i32,
    /// 开闸前补发多少毫秒的缓存音频
    #[serde(default = "default_preroll")]
    pub preroll_ms: u32,
}

impl Default for AudioConfig {
    fn default() -> Self {
        Self {
            mic_enabled: false,
            capture_backend: default_backend(),
            input_device: None,
            input_volume: 1.0,
            input_muted: false,
            input_mode: default_mode(),
            vad_threshold: default_vad(),
            voice_hold_ms: default_hold(),
            bitrate: default_bitrate(),
            frame_size: default_frame(),
            music_mode: false,
            stereo: false,
            high_pass: true,
            gate_depth: default_gate_depth(),
            noise_suppressor: default_suppressor(),
            ans_mode: default_ans(),
            preroll_ms: default_preroll(),
        }
    }
}

impl AudioConfig {
    pub fn normalize(mut self) -> Self {
        self.capture_backend = match self.capture_backend.as_str() {
            "webview" => "webview".to_string(),
            _ => "volc".to_string(),
        };
        self.input_device = self
            .input_device
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        self.input_volume = self.input_volume.clamp(0.0, 2.0);
        if self.input_mode != "ptt" && self.input_mode != "open" {
            self.input_mode = "vad".to_string();
        }
        self.vad_threshold = self.vad_threshold.clamp(-80.0, 0.0);
        self.voice_hold_ms = self.voice_hold_ms.clamp(100, 1000);
        self.bitrate = self.bitrate.clamp(8, 256);
        self.frame_size = match self.frame_size {
            10 | 20 | 40 | 60 => self.frame_size,
            _ => 20,
        };
        self.gate_depth = self.gate_depth.clamp(0.0, 40.0);
        self.noise_suppressor = match self.noise_suppressor.as_str() {
            "off" | "gate" => self.noise_suppressor.clone(),
            _ => "chromium".to_string(),
        };
        self.ans_mode = self.ans_mode.clamp(0, 4);
        self.preroll_ms = self.preroll_ms.clamp(0, 400);
        self
    }

    pub fn stereo(&self) -> bool {
        self.stereo || self.music_mode
    }

    pub fn codec(&self) -> i32 {
        if self.music_mode {
            5
        } else {
            4
        }
    }
}
