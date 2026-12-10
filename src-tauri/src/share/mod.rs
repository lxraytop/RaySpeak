//! 屏幕共享的日志容器与系统声音采集（Rust 侧）。
//!
//! 控制面在 [`signal`]：房主自带 WebSocket 信令服务端，观众直连它或自建中继，
//! SDP/ICE 走 WebSocket。这里只剩两件事：
//! - **系统声音**：WASAPI 进程回环，`share_audio_*` 系列命令；
//! - **日志**：脱敏后的共享诊断日志，供界面「连接诊断」面板显示。
//!
//! **画面采集不在 Rust 侧**。屏幕共享走 WebView2 原生 `getDisplayMedia`
//! （Windows Graphics Capture 内核），轨道直接交给 WebRTC 编码发送。
//! 早先那套「WGC → CPU 读回 → JPEG → Tauri IPC → JS 解码 → 再编码」有两次有损压缩
//! 加两次跨进程搬运，实测 30fps 就是天花板；原生路径实测 1920×1200 单帧编码 6.43ms。
//!
//! 角色状态机（谁在共享、谁在看、协商到哪一步）都在前端 `host.ts` / `viewer.ts`，
//! Rust 不保存第二份，避免断线重连时两份状态对不上。

pub mod audio;
pub mod error;
pub mod media;
pub mod signal;

use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter, Manager, State};

const MAX_LOGS: usize = 120;

pub struct ShareManager {
    app: AppHandle,
    logs: Mutex<Vec<String>>,
    audio: Mutex<Option<Arc<audio::AudioSession>>>,
}

impl ShareManager {
    pub fn new(app: AppHandle) -> Self {
        Self {
            app,
            logs: Mutex::new(Vec::new()),
            audio: Mutex::new(None),
        }
    }

    pub fn log(&self, line: impl Into<String>) {
        let line = line.into();
        let line = scrub(&line);
        let mut logs = self.logs.lock().unwrap();
        logs.push(line.clone());
        if logs.len() > MAX_LOGS {
            let drop = logs.len() - MAX_LOGS;
            logs.drain(0..drop);
        }
        drop(logs);
        let _ = self.app.emit("ts://share-log", line);
    }

    pub fn logs(&self) -> Vec<String> {
        self.logs.lock().unwrap().clone()
    }
}

/// 去掉可能混进日志的服务器地址与主机名。
fn scrub(line: &str) -> String {
    let mut text = line.to_string();
    for secret in [crate::SERVER_ADDR, crate::SERVER_HOST] {
        if !secret.is_empty() {
            text = text.replace(secret, "服务器");
        }
    }
    text
}

// ---------- 命令 ----------

#[tauri::command]
pub fn share_logs(state: State<'_, Arc<ShareManager>>) -> Vec<String> {
    state.logs()
}

#[tauri::command]
pub async fn share_audio_start(
    state: State<'_, Arc<ShareManager>>,
) -> Result<audio::AudioInfo, String> {
    if state.audio.lock().unwrap().is_some() {
        return Err(error::code("audio", "busy", "系统音频已在采集"));
    }
    let session = audio::AudioSession::start().await.map_err(error::audio)?;
    let info = session.info();
    if state.audio.lock().unwrap().is_some() {
        session.stop().await;
        return Err(error::code("audio", "busy", "系统音频已在采集"));
    }
    *state.audio.lock().unwrap() = Some(Arc::new(session));
    Ok(info)
}

#[tauri::command]
pub fn share_audio_read(
    state: State<'_, Arc<ShareManager>>,
    max_frames: u32,
) -> Result<tauri::ipc::Response, String> {
    let session = state
        .audio
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| error::code("audio", "not-running", "系统音频未启动"))?;
    // 前端按 ~20ms 拉取；上限 200ms，避免一次分配过大。
    let frames = (max_frames as usize).clamp(1, 9_600);
    Ok(tauri::ipc::Response::new(session.read(frames)))
}

#[tauri::command]
pub async fn share_audio_stop(state: State<'_, Arc<ShareManager>>) -> Result<(), String> {
    let session = state.audio.lock().unwrap().take();
    if let Some(session) = session {
        session.stop().await;
    }
    Ok(())
}

pub fn setup(app: &tauri::App) {
    let share = Arc::new(ShareManager::new(app.handle().clone()));
    app.manage(share);
    // 信令服务是独立状态：房主模式进入共享页时就能监听端口。
    signal::setup(app);
    // 媒体主机：DXGI 采集 + NVENC 硬编 + webrtc-rs 发送。
    media::setup(app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logs_scrub_the_server_address() {
        let line = format!("连接 {} 失败", crate::SERVER_ADDR);
        assert!(!scrub(&line).contains(crate::SERVER_HOST));
    }
}
