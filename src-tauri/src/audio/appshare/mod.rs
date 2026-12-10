//! 应用音频共享：把「其他应用正在播放的声音」合入语音上行。
//!
//! 与屏幕共享里的 `share/audio.rs` 不是一条链路：那边是给 WebRTC 用的系统
//! 回环（排除本进程），这边是语音通信用，需要按应用挑目标、和麦克风混音，
//! 并交给同一个 Opus 编码器发送。
//!
//! 平台实现见 `windows.rs`（WASAPI 进程回环，Win10 2004+）；其他平台返回错误。

use serde::Serialize;

/// 可共享的目标：某个应用（按音频会话枚举出来）。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppTarget {
    pub pid: u32,
    /// 展示名（优先音频会话显示名，退回进程名）
    pub name: String,
    /// 进程可执行文件名，用于跨会话记忆选择
    pub exe: String,
    /// 会话此刻是否在出声；false = 会话还在但暂停了（仍可选中，恢复播放即可）
    pub playing: bool,
}

/// 共享状态快照，供设置页轮询。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppShareStatus {
    pub running: bool,
    pub name: String,
    pub pid: Option<u32>,
    /// 0.0..1.5
    pub volume: f32,
    /// 最近一帧应用音频的电平（dBFS）
    pub level_db: f32,
    /// 已随语音发出的帧数
    pub frames: u64,
    /// 取不到样本、用静音补齐的帧数
    pub underruns: u64,
    /// 连续无声音输出的时长（毫秒）
    pub idle_ms: u64,
    /// 共享期间实际使用的 Opus codec（5 = 音乐）
    pub codec: i32,
    /// 每 20 ms 帧的处理耗时（混音 + 编码，近 1 秒均值，毫秒）。
    /// 接近或超过 20 就说明 CPU 跟不上，卡顿不是时钟问题。
    pub tick_ms: f32,
    /// 应用音频缓冲深度（毫秒）；稳定在 60~100 属于正常
    pub buffered_ms: f32,
    pub error: Option<String>,
    pub hint: Option<String>,
}

impl Default for AppShareStatus {
    fn default() -> Self {
        Self {
            running: false,
            name: String::new(),
            pid: None,
            volume: 1.0,
            level_db: -90.0,
            frames: 0,
            underruns: 0,
            idle_ms: 0,
            codec: 4,
            tick_ms: 0.0,
            buffered_ms: 0.0,
            error: None,
            hint: None,
        }
    }
}

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub use windows::{list_targets, AppCapture};

#[cfg(not(target_os = "windows"))]
mod stub;
#[cfg(not(target_os = "windows"))]
pub use stub::{list_targets, AppCapture};
