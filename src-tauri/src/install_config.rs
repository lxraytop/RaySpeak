//! 安装器写入的 `install.json`（位于用户配置目录）。
//!
//! 只提供「默认值」：App 首次启动时把它们合并进设置，用户之后手动改过的值不会被覆盖。
//! 服务器地址是唯一会影响连接逻辑的字段——允许私有部署把客户端指向自己的服务器。

use std::path::PathBuf;

use serde_json::Value;
use tauri::{AppHandle, Manager};

pub fn config_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("install.json"))
}

pub fn read(app: &AppHandle) -> Option<Value> {
    let path = config_path(app)?;
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

/// 安装器里填的服务器地址（`host:port`）；没配或留空时返回 None，沿用内置默认。
pub fn server_override(app: &AppHandle) -> Option<String> {
    let value = read(app)?;
    let server = value.get("server")?.as_str()?.trim();
    if server.is_empty() {
        None
    } else {
        Some(server.to_string())
    }
}
