//! 采集层：统一输出 48 kHz / 单声道 / f32 的 20 ms 帧。

pub mod volc;

use std::path::Path;
use std::time::Duration;

use serde::Serialize;

pub const RATE: u32 = 48_000;
/// 20 ms 一帧：veRTC 固定按 20 ms 回调。
pub const FRAME_SAMPLES: usize = 960;

#[derive(Debug, Clone)]
pub struct Frame {
    pub pcm: Vec<f32>,
    /// 采集侧单调递增时间戳，单位微秒；只用于统计与门控节奏
    #[allow(dead_code)]
    pub ts_us: i64,
}

impl Frame {
    pub fn new(pcm: Vec<f32>, ts_us: i64) -> Self {
        Self { pcm, ts_us }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

pub trait Capture: Send {
    fn start(&mut self) -> Result<(), String>;
    fn stop(&mut self);
    fn devices(&mut self) -> Result<Vec<DeviceInfo>, String>;
    fn select_device(&mut self, id: &str) -> Result<(), String>;
    /// 0.0..2.0
    fn set_gain(&mut self, gain: f32);
    /// 阻塞至多 timeout，返回一帧；None = 超时
    fn poll(&mut self, timeout: Duration) -> Option<Frame>;
}

pub fn volc_devices(resource_dir: Option<&Path>) -> Result<Vec<DeviceInfo>, String> {
    volc::list_devices(resource_dir)
}