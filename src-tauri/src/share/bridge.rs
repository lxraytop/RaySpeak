// Narrow command surface for the embedded share room. These are plugin
// commands so the remote page can be granted only capture access; the app's
// own command surface stays closed to remote origins.

use std::sync::Arc;

use tauri::{AppHandle, Manager};

use super::{audio, capture, ShareManager};

fn manager(app: &AppHandle) -> Result<Arc<ShareManager>, String> {
    app.try_state::<Arc<ShareManager>>()
        .map(|state| state.inner().clone())
        .ok_or_else(|| "共享服务未初始化".to_string())
}

#[tauri::command]
async fn capture_sources() -> Result<Vec<capture::CaptureSource>, String> {
    capture::sources()
}

#[tauri::command]
async fn capture_start(
    app: AppHandle,
    source_id: String,
    resolution: u32,
    frame_rate: u32,
) -> Result<capture::CaptureInfo, String> {
    manager(&app)?
        .start_capture_bridge(&source_id, resolution, frame_rate)
        .await
}

#[tauri::command]
async fn capture_frame(app: AppHandle, id: String) -> Result<tauri::ipc::Response, String> {
    manager(&app)?.capture_frame(&id).await
}

#[tauri::command]
fn capture_stats(app: AppHandle, id: String) -> Option<capture::CaptureStats> {
    manager(&app).ok()?.capture_stats(&id)
}

#[tauri::command]
async fn capture_stop(app: AppHandle, id: String) -> Result<(), String> {
    manager(&app)?.stop_capture(&id).await
}

#[tauri::command]
async fn audio_start(app: AppHandle) -> Result<audio::AudioInfo, String> {
    manager(&app)?.start_audio_bridge().await
}

#[tauri::command]
fn audio_read(app: AppHandle, max_frames: u32) -> Result<tauri::ipc::Response, String> {
    manager(&app)?.read_audio(max_frames)
}

#[tauri::command]
async fn audio_stop(app: AppHandle) -> Result<(), String> {
    manager(&app)?.stop_audio().await
}

pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("rayshare")
        .invoke_handler(tauri::generate_handler![
            capture_sources,
            capture_start,
            capture_frame,
            capture_stats,
            capture_stop,
            audio_start,
            audio_read,
            audio_stop
        ])
        .build()
}