//! 共享层的错误码。
//!
//! 统一格式为 `scope/reason|面向用户的中文消息`，前端 `share/failure.ts` 只认前半段，
//! 后半段作为补充说明直接展示。这样 Rust 侧新增细分原因时，界面不必跟着改文案表。
//!
//! scope 只有三类，对应 Piik 的失败分层：
//! - `audio`：本机系统声音采集（设备、权限）
//! - `server`：TeamSpeak 服务端信令（未连接、频道错、分片过大、发送失败）
//! - `session`：共享会话（人满、被拒、PIN 不符、共享者已离开）
//!
//! 画面采集已改用 WebView2 原生 `getDisplayMedia`，失败由前端按 DOMException
//! 分类（见 `src/share/failure.ts`），不再走这里的 `capture/*` 代码。

use std::fmt::Display;

/// 组装错误串：`scope/reason|消息`。
pub fn code(scope: &str, reason: &str, message: impl Display) -> String {
    format!("{scope}/{reason}|{message}")
}

pub fn audio(message: impl Display) -> String {
    code("audio", "failed", message)
}

/// 服务端信令：`not-connected` / `no-channel` / `too-large` / `delivery-failed`。
pub fn server(reason: &str, message: impl Display) -> String {
    code("server", reason, message)
}

/// 自建中继：`offline` / `auth` / `protocol`。中继客户端在前端，这里只保留同一套代码语义。
#[allow(dead_code)]
pub fn relay(reason: &str, message: impl Display) -> String {
    code("relay", reason, message)
}

/// 会话层：`full` / `denied` / `pin` / `gone`。
#[allow(dead_code)]
pub fn session(reason: &str, message: impl Display) -> String {
    code("session", reason, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_are_stable_and_readable() {
        assert_eq!(
            server("not-connected", "尚未连接"),
            "server/not-connected|尚未连接"
        );
        assert_eq!(audio("回环不可用"), "audio/failed|回环不可用");
    }

    #[test]
    fn message_keeps_its_pipe_separator_intact() {
        let value = code("capture", "failed", "a | b");
        let (head, tail) = value.split_once('|').unwrap();
        assert_eq!(head, "capture/failed");
        assert_eq!(tail, "a | b");
    }
}
