//! 程序数据落盘位置：优先 `<安装目录>\data`，让 C 盘零占用。
//!
//! 放这里的三样东西以前全在 C 盘用户目录，也正是清理工具最爱动的地方：
//! - `data\identity.dat`（私钥，丢了就得重新生成身份）
//! - `data\install.json`（安装器写的默认配置）
//! - `data\webview\`（WebView2 用户数据：localStorage 里的设置、共享配置、
//!   联系人/头像缓存、UI 状态）
//!
//! 装到只读目录（如 Program Files）或便携环境探测不可写时，自动退回原来的
//! `%APPDATA%\gg.rayspeak.app`，不会因为写不进去而启动失败。
//!
//! 首次以新布局启动会把旧位置的东西搬过来（身份与配置直接复制，WebView2 数据
//! 整目录复制成功后删旧目录），所以用户设置不丢、C 盘同时被清空。

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use tauri::{AppHandle, Manager};

static ROOT: OnceLock<PathBuf> = OnceLock::new();
static MIGRATED: OnceLock<()> = OnceLock::new();

fn probe_writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(".write-test");
    match std::fs::write(&probe, b"ok") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn legacy_config_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok()
}

fn legacy_local_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_local_data_dir().ok()
}

/// 数据根目录：`<exe 目录>\data`；安装目录不可写时退回旧配置目录。
pub fn data_root(app: &AppHandle) -> PathBuf {
    ROOT.get_or_init(|| {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                let candidate = dir.join("data");
                if probe_writable(&candidate) {
                    return candidate;
                }
            }
        }
        legacy_config_dir(app).unwrap_or_else(std::env::temp_dir)
    })
    .clone()
}

/// WebView2 用户数据目录（localStorage 等）。
pub fn webview_dir(app: &AppHandle) -> PathBuf {
    data_root(app).join("webview")
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// 首次以新布局启动时把旧位置的数据搬进安装目录；幂等。
///
/// 只搬自己的东西，搬不动的（文件被占用等）原样留在原处，绝不让启动失败。
pub fn migrate_legacy(app: &AppHandle) {
    MIGRATED.get_or_init(|| {
        let root = data_root(app);
        let Some(old_cfg) = legacy_config_dir(app) else {
            return;
        };
        let old_local = legacy_local_dir(app);
        migrate_between(&root, &old_cfg, old_local.as_deref());
    });
}

/// 迁移本体：给定新根目录与旧的两个目录，独立可测。
fn migrate_between(root: &Path, old_cfg: &Path, old_local: Option<&Path>) {
    // 退回到旧目录了（只读安装目录），没有可搬的
    if old_cfg == root {
        return;
    }

    for name in ["identity.dat", "install.json"] {
        let old = old_cfg.join(name);
        let new = root.join(name);
        if old.is_file() && !new.exists() {
            let _ = std::fs::create_dir_all(root);
            if std::fs::copy(&old, &new).is_ok() {
                let _ = std::fs::remove_file(&old);
            }
        }
    }

    // WebView2 数据：旧 `<local>\EBWebView` → 新 `<data>\webview\EBWebView`。
    // 整个搬走才能保住 localStorage 里的设置；失败的半成品直接删掉，让
    // WebView2 在新位置建一个干净的。
    if let Some(old_local) = old_local {
        let old_view = old_local.join("EBWebView");
        let new_view = root.join("webview").join("EBWebView");
        if old_view.is_dir() && !new_view.exists() {
            match copy_dir(&old_view, &new_view) {
                Ok(()) => {
                    let _ = std::fs::remove_dir_all(&old_view);
                }
                Err(_) => {
                    let _ = std::fs::remove_dir_all(&new_view);
                }
            }
        }
    }

    // 旧目录空了才删得掉（`remove_dir` 不递归，不会误伤别的文件）
    let _ = std::fs::remove_dir(old_cfg);
    if let Some(old_local) = old_local {
        let _ = std::fs::remove_dir(old_local);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "rayspeak-paths-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn migrates_identity_config_and_webview_then_cleans_old() {
        let base = temp_dir("migrate");
        let old_cfg = base.join("old-config");
        let old_local = base.join("old-local");
        let root = base.join("data");
        std::fs::create_dir_all(&old_cfg).unwrap();
        std::fs::create_dir_all(&old_local).unwrap();
        std::fs::write(old_cfg.join("identity.dat"), "id").unwrap();
        std::fs::write(old_cfg.join("install.json"), "{\"server\":\"x\"}").unwrap();
        let profile = old_local.join("EBWebView").join("Default").join("Local Storage");
        std::fs::create_dir_all(&profile).unwrap();
        std::fs::write(profile.join("leveldb"), "settings").unwrap();

        migrate_between(&root, &old_cfg, Some(&old_local));

        assert_eq!(std::fs::read_to_string(root.join("identity.dat")).unwrap(), "id");
        assert_eq!(std::fs::read_to_string(root.join("install.json")).unwrap(), "{\"server\":\"x\"}");
        let copied = root.join("webview").join("EBWebView").join("Default").join("Local Storage").join("leveldb");
        assert_eq!(std::fs::read_to_string(copied).unwrap(), "settings");
        // 旧位置被清走（C 盘零占用）
        assert!(!old_cfg.join("identity.dat").exists());
        assert!(!old_local.join("EBWebView").exists());
        assert!(!old_cfg.exists());
        assert!(!old_local.exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn does_not_overwrite_existing_new_data() {
        let base = temp_dir("keep");
        let old_cfg = base.join("old-config");
        let root = base.join("data");
        std::fs::create_dir_all(&old_cfg).unwrap();
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(old_cfg.join("identity.dat"), "old").unwrap();
        std::fs::write(root.join("identity.dat"), "new").unwrap();

        migrate_between(&root, &old_cfg, None);

        assert_eq!(std::fs::read_to_string(root.join("identity.dat")).unwrap(), "new");
        // 新数据已存在时不覆盖，也不删旧文件
        assert_eq!(std::fs::read_to_string(old_cfg.join("identity.dat")).unwrap(), "old");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn fallback_layout_is_a_noop() {
        let base = temp_dir("fallback");
        let cfg = base.join("cfg");
        std::fs::create_dir_all(&cfg).unwrap();
        std::fs::write(cfg.join("identity.dat"), "id").unwrap();
        // data_root 退回旧配置目录时：新旧同路径，什么也不做
        migrate_between(&cfg, &cfg, None);
        assert_eq!(std::fs::read_to_string(cfg.join("identity.dat")).unwrap(), "id");
        let _ = std::fs::remove_dir_all(&base);
    }
}
