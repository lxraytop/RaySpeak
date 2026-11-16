use serde::Deserialize;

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

fn default_denoise() -> String {
    "rnnoise".to_string()
}

fn default_mix() -> f32 {
    1.0
}

fn default_atten_db() -> f32 {
    100.0
}

fn default_preroll() -> u32 {
    120
}

/// 采集配置。前端每次设置变化都会整体下发（不是增量补丁）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioConfig {
    #[serde(default)]
    pub mic_enabled: bool,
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
    /// off | rnnoise | dfn
    #[serde(default = "default_denoise")]
    pub denoise: String,
    /// 降噪干湿比：1.0 全降噪，0.0 直通
    #[serde(default = "default_mix")]
    pub denoise_mix: f32,
    /// DFN 最大衰减（dB）；>= 100 不限制
    #[serde(default = "default_atten_db")]
    pub dfn_atten_db: f32,
    #[serde(default = "default_true")]
    pub dfn_post_filter: bool,
    /// 开闸前补发多少毫秒的缓存音频
    #[serde(default = "default_preroll")]
    pub preroll_ms: u32,
}

impl Default for AudioConfig {
    fn default() -> Self {
        Self {
            mic_enabled: false,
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
            denoise: default_denoise(),
            denoise_mix: default_mix(),
            dfn_atten_db: default_atten_db(),
            dfn_post_filter: true,
            preroll_ms: default_preroll(),
        }
    }
}

impl AudioConfig {
    pub fn normalize(mut self) -> Self {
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
        self.denoise = match self.denoise.as_str() {
            "off" => "off".to_string(),
            "dfn" => "dfn".to_string(),
            _ => "rnnoise".to_string(),
        };
        self.denoise_mix = self.denoise_mix.clamp(0.0, 1.0);
        self.dfn_atten_db = self.dfn_atten_db.clamp(0.0, 100.0);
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
