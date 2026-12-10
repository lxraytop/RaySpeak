//! 非 Windows 平台的占位实现：RaySpeak 只发布 Windows 桌面版，这里仅保证
//! 其他平台仍可 `cargo check`，运行时明确报「不支持」。

use super::AppTarget;

pub struct AppCapture {
    pid: Option<u32>,
}

impl AppCapture {
    pub fn start(_pid: Option<u32>) -> Result<Self, String> {
        Err("应用音频共享仅支持 Windows 10 2004 及以上".to_string())
    }

    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    pub fn buffered(&self) -> usize {
        0
    }

    pub fn underruns(&self) -> u64 {
        0
    }

    pub fn read_mono(&mut self, out: &mut [f32]) {
        out.fill(0.0);
    }

    pub fn stop(&mut self) {}
}

pub fn list_targets() -> Result<Vec<AppTarget>, String> {
    Ok(Vec::new())
}
