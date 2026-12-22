//! 安装 / 卸载的实际动作：解压载荷、写配置、建快捷方式、写注册表。
//!
//! 所有系统操作都走外部命令（reg.exe / powershell.exe），不引入额外 crate：
//! 安装器只在本机跑一次，命令行的可读性比直接调 Win32 API 更重要。

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::payload::Payload;

pub const APP_NAME: &str = "RaySpeak";
pub const APP_EXE: &str = "RaySpeak.exe";
pub const UNINSTALL_EXE: &str = "Uninstall RaySpeak.exe";
/// 主应用的 Tauri identifier：用户数据与安装器配置都放在 %APPDATA%\<identifier>
const APP_IDENTIFIER: &str = "gg.rayspeak.app";
/// 与主程序 src-tauri/src/lib.rs 的 SERVER_ADDR 保持一致。
pub const DEFAULT_SERVER: &str = "ray.ts3.uno:9987";

const UNINSTALL_KEY: &str =
    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\RaySpeak";
const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct InstallOptions {
    pub dir: String,
    pub desktop_shortcut: bool,
    pub start_menu_shortcut: bool,
    pub autostart: bool,
    pub nickname: String,
    pub server: String,
    pub denoise: String,
    pub input_mode: String,
    pub input_volume: u32,
    pub output_volume: u32,
    pub share_resolution: u32,
    pub share_fps: u32,
    pub share_audio: bool,
    pub signal_port: u32,
    pub volc_app_id: String,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UninstallOptions {
    pub dir: String,
    /// 保留 %APPDATA% 下的身份、设置与聊天缓存
    pub keep_data: bool,
    /// 安装目录里的程序还开着时，直接结束掉
    pub kill_running: bool,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub phase: String,
    pub percent: f64,
    pub file: String,
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub message: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub dir: String,
    pub files: usize,
    pub bytes: u64,
    pub config_path: String,
    pub app_version: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Bootstrap {
    pub mode: String,
    pub version: String,
    pub app_version: String,
    pub default_dir: String,
    pub existing_dir: Option<String>,
    pub existing_version: Option<String>,
    /// 旧版自定义安装器写在 `<安装目录>\data\install.json` 里的服务器地址。
    pub existing_server: Option<String>,
    pub has_payload: bool,
    pub payload_files: usize,
    pub payload_bytes: u64,
    pub app_running: bool,
    pub default_server: String,
    pub uninstall_dir: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DirCheck {
    pub exists: bool,
    pub writable: bool,
    pub free_bytes: u64,
    pub error: Option<String>,
}

// ---------- 小工具 ----------

fn hidden(program: &str) -> Command {
    use std::os::windows::process::CommandExt;
    let mut command = Command::new(program);
    // 不弹控制台窗口
    command.creation_flags(0x0800_0000);
    command
}

fn ps_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn env_dir(key: &str) -> Option<PathBuf> {
    let value = std::env::var(key).ok()?;
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

pub fn default_install_dir() -> PathBuf {
    env_dir("LOCALAPPDATA")
        .unwrap_or_else(|| PathBuf::from(r"C:\Users\Public"))
        .join("Programs")
        .join(APP_NAME)
}

pub fn app_config_dir() -> Option<PathBuf> {
    env_dir("APPDATA").map(|dir| dir.join(APP_IDENTIFIER))
}

fn emit(app: &AppHandle, phase: &str, percent: f64, file: &str, done: u64, total: u64, message: &str) {
    let _ = app.emit(
        "setup://progress",
        Progress {
            phase: phase.to_string(),
            percent,
            file: file.to_string(),
            bytes_done: done,
            bytes_total: total,
            message: message.to_string(),
        },
    );
}

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ---------- 注册表 ----------

fn reg_query_value(key: &str, name: &str) -> Option<String> {
    let output = hidden("reg")
        .args(["query", key, "/v", name])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    for line in text.lines() {
        // 行格式：    InstallLocation    REG_SZ    C:\path
        if let Some(index) = line.find("REG_SZ") {
            let value = line[index + "REG_SZ".len()..].trim();
            // NSIS 写进来的值带引号，去掉再比较，否则路径会被当成带引号的字符串
            let value = value.trim_matches('"').trim();
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn reg_set(key: &str, name: &str, kind: &str, value: &str) -> Result<(), String> {
    let output = hidden("reg")
        .args(["add", key, "/v", name, "/t", kind, "/d", value, "/f"])
        .output()
        .map_err(|e| format!("无法调用 reg.exe：{e}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "写入注册表失败（{name}）：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

fn reg_delete_key(key: &str) {
    let _ = hidden("reg").args(["delete", key, "/f"]).output();
}

fn reg_delete_value(key: &str, name: &str) {
    let _ = hidden("reg").args(["delete", key, "/v", name, "/f"]).output();
}

pub fn installed_dir() -> Option<String> {
    let dir = reg_query_value(UNINSTALL_KEY, "InstallLocation")?;
    // 注册表可能是上次卸载留下的残值：目录里没有主程序就当没装过。
    if PathBuf::from(&dir).join(APP_EXE).is_file() {
        Some(dir)
    } else {
        None
    }
}

pub fn installed_version() -> Option<String> {
    reg_query_value(UNINSTALL_KEY, "DisplayVersion")
}

/// 升级时沿用旧安装的服务器地址；它只在本机安装目录里，不放在 C 盘用户目录。
pub fn existing_server() -> Option<String> {
    let dir = installed_dir()?;
    let path = PathBuf::from(dir).join("data").join("install.json");
    let text = std::fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    value
        .get("server")?
        .as_str()
        .map(str::trim)
        .filter(|server| !server.is_empty())
        .map(ToOwned::to_owned)
}

// ---------- 进程 ----------

pub fn is_app_running() -> bool {
    let Ok(output) = hidden("tasklist")
        .args(["/FI", &format!("IMAGENAME eq {APP_EXE}"), "/NH"])
        .output()
    else {
        return false;
    };
    let text = String::from_utf8_lossy(&output.stdout);
    // 逐行比对映像名：卸载程序自己叫 "Uninstall RaySpeak.exe"，不能被 contains 误伤。
    text.lines().any(|line| {
        line.split_whitespace()
            .next()
            .map(|name| name.eq_ignore_ascii_case(APP_EXE))
            .unwrap_or(false)
    })
}

fn kill_app() {
    let _ = hidden("taskkill")
        .args(["/IM", APP_EXE, "/F", "/T"])
        .output();
}

// ---------- 快捷方式 ----------

fn create_shortcuts(exe: &Path, dir: &Path, desktop: bool, start_menu: bool) -> Result<(), String> {
    if !desktop && !start_menu {
        return Ok(());
    }
    let mut script = String::from("$ErrorActionPreference='Stop'\n$ws = New-Object -ComObject WScript.Shell\n$paths = @()\n");
    if desktop {
        script.push_str("$paths += (Join-Path ([Environment]::GetFolderPath('Desktop')) 'RaySpeak.lnk')\n");
    }
    if start_menu {
        script.push_str("$paths += (Join-Path ([Environment]::GetFolderPath('Programs')) 'RaySpeak.lnk')\n");
    }
    script.push_str(&format!(
        "foreach ($p in $paths) {{ $s = $ws.CreateShortcut($p); $s.TargetPath = {}; $s.WorkingDirectory = {}; $s.IconLocation = {}; $s.Description = 'RaySpeak 语音客户端'; $s.Save() }}\n",
        ps_quote(&exe.to_string_lossy()),
        ps_quote(&dir.to_string_lossy()),
        ps_quote(&format!("{},0", exe.to_string_lossy())),
    ));
    run_powershell(&script)
}

fn remove_shortcuts() {
    let script = "$ErrorActionPreference='SilentlyContinue'\n$paths = @((Join-Path ([Environment]::GetFolderPath('Desktop')) 'RaySpeak.lnk'), (Join-Path ([Environment]::GetFolderPath('Programs')) 'RaySpeak.lnk'))\nforeach ($p in $paths) { if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force } }\n";
    let _ = run_powershell(script);
}

fn run_powershell(script: &str) -> Result<(), String> {
    let output = hidden("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ])
        .output()
        .map_err(|e| format!("无法调用 PowerShell：{e}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "PowerShell 执行失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

// ---------- 目录检查 ----------

pub fn check_dir(path: &str) -> DirCheck {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return DirCheck {
            exists: false,
            writable: false,
            free_bytes: 0,
            error: Some("请选择安装位置".to_string()),
        };
    }
    let dir = PathBuf::from(trimmed.replace('/', "\\"));
    if !dir.is_absolute() {
        return DirCheck {
            exists: false,
            writable: false,
            free_bytes: 0,
            error: Some("安装位置必须是绝对路径".to_string()),
        };
    }
    let exists = dir.is_dir();
    let mut writable = false;
    let mut error = None;
    if let Err(e) = std::fs::create_dir_all(&dir) {
        error = Some(format!("无法创建目录：{e}"));
    } else {
        let probe = dir.join(".rayspeak-write-test");
        match std::fs::write(&probe, b"ok") {
            Ok(()) => {
                writable = true;
                let _ = std::fs::remove_file(&probe);
            }
            Err(e) => error = Some(format!("该目录不可写（可能需要管理员权限）：{e}")),
        }
    }
    DirCheck {
        exists,
        writable,
        free_bytes: free_bytes(&dir),
        error,
    }
}

fn free_bytes(dir: &Path) -> u64 {
    let Some(drive) = dir.to_string_lossy().chars().next() else {
        return 0;
    };
    let Ok(output) = hidden("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            &format!("(Get-PSDrive -Name {drive}).Free"),
        ])
        .output()
    else {
        return 0;
    };
    String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<u64>()
        .unwrap_or(0)
}

// ---------- 安装 ----------

pub fn install(app: &AppHandle, options: InstallOptions) -> Result<Summary, String> {
    // 统一成反斜杠：手输的路径可能带正斜杠，写进注册表/快捷方式会变成混合分隔符。
    let dir = PathBuf::from(options.dir.trim().replace('/', "\\"));
    if !dir.is_absolute() {
        return Err("安装位置必须是绝对路径".to_string());
    }
    emit(app, "prepare", 0.0, "", 0, 0, "正在准备安装目录…");
    if is_app_running() {
        return Err("RaySpeak 正在运行，请先退出后再安装".to_string());
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建安装目录：{e}"))?;
    let probe = dir.join(".rayspeak-write-test");
    std::fs::write(&probe, b"ok").map_err(|e| format!("安装目录不可写：{e}"))?;
    let _ = std::fs::remove_file(&probe);

    let mut payload = Payload::open_self()?.ok_or("安装包损坏：未找到内置的应用文件")?;
    let total = payload.total_original.max(1);
    let entries = payload.index.entries.clone();
    let app_version = if payload.index.app_version.is_empty() {
        env!("CARGO_PKG_VERSION").to_string()
    } else {
        payload.index.app_version.clone()
    };
    let done = AtomicU64::new(0);

    for entry in &entries {
        let percent = 2.0 + 90.0 * done.load(Ordering::Relaxed) as f64 / total as f64;
        emit(
            app,
            "extract",
            percent,
            &entry.path,
            done.load(Ordering::Relaxed),
            total,
            "正在写入文件…",
        );
        let app_handle = app.clone();
        let name = entry.path.clone();
        let counter = &done;
        payload.extract(entry, &dir, |read| {
            let now = counter.fetch_add(read, Ordering::Relaxed) + read;
            // 每 4MB 报一次，避免事件刷爆 IPC。
            if now % (4 * 1024 * 1024) < read {
                let percent = 2.0 + 90.0 * now as f64 / total as f64;
                emit(
                    &app_handle,
                    "extract",
                    percent,
                    &name,
                    now,
                    total,
                    "正在写入文件…",
                );
            }
        })?;
    }

    // 火山 veRTC 的 AppId：留空则沿用安装包里自带的那份。
    let app_id = options.volc_app_id.trim();
    if !app_id.is_empty() {
        let target = dir.join("volc").join("appid.txt");
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&target, format!("{app_id}\n"))
            .map_err(|e| format!("写入 AppId 失败：{e}"))?;
    }

    emit(app, "config", 94.0, "", total, total, "正在生成卸载程序与配置…");
    let exe = dir.join(APP_EXE);
    let uninstaller = dir.join(UNINSTALL_EXE);
    payload.copy_shell(&uninstaller)?;

    let config_path = write_install_config(&options, &dir, &app_version)?;

    emit(app, "shortcut", 96.0, "", total, total, "正在创建快捷方式…");
    create_shortcuts(
        &exe,
        &dir,
        options.desktop_shortcut,
        options.start_menu_shortcut,
    )?;

    emit(app, "registry", 98.0, "", total, total, "正在写入注册表…");
    // 先清掉旧安装器（NSIS）留下的键，避免残留 MainBinaryName 之类的无关值。
    reg_delete_key(UNINSTALL_KEY);
    let dir_text = dir.to_string_lossy().to_string();
    reg_set(UNINSTALL_KEY, "DisplayName", "REG_SZ", APP_NAME)?;
    reg_set(UNINSTALL_KEY, "DisplayVersion", "REG_SZ", &app_version)?;
    reg_set(UNINSTALL_KEY, "Publisher", "REG_SZ", APP_NAME)?;
    reg_set(UNINSTALL_KEY, "InstallLocation", "REG_SZ", &dir_text)?;
    reg_set(
        UNINSTALL_KEY,
        "UninstallString",
        "REG_SZ",
        &format!("\"{}\" --uninstall", uninstaller.to_string_lossy()),
    )?;
    reg_set(
        UNINSTALL_KEY,
        "DisplayIcon",
        "REG_SZ",
        &format!("{},0", exe.to_string_lossy()),
    )?;
    reg_set(UNINSTALL_KEY, "NoModify", "REG_DWORD", "1")?;
    reg_set(UNINSTALL_KEY, "NoRepair", "REG_DWORD", "1")?;
    let estimated_kb = (payload.total_original / 1024).max(1);
    reg_set(UNINSTALL_KEY, "EstimatedSize", "REG_DWORD", &estimated_kb.to_string())?;

    if options.autostart {
        reg_set(
            RUN_KEY,
            APP_NAME,
            "REG_SZ",
            &format!("\"{}\"", exe.to_string_lossy()),
        )?;
    } else {
        reg_delete_value(RUN_KEY, APP_NAME);
    }

    emit(app, "done", 100.0, "", total, total, "安装完成");
    Ok(Summary {
        dir: dir_text,
        files: entries.len(),
        bytes: payload.total_original,
        config_path,
        app_version,
    })
}

fn write_install_config(
    options: &InstallOptions,
    dir: &Path,
    app_version: &str,
) -> Result<String, String> {
    // 跟着安装目录走：`<安装目录>\data\install.json`，与主程序的 `paths::data_root` 对齐。
    // 不写 %APPDATA% 了 —— 那边会被清理工具误伤，而且还占 C 盘。
    let config_dir = dir.join("data");
    std::fs::create_dir_all(&config_dir).map_err(|e| format!("无法创建配置目录：{e}"))?;
    let server = if options.server.trim().is_empty() {
        DEFAULT_SERVER.to_string()
    } else {
        options.server.trim().to_string()
    };
    let nickname = options.nickname.trim();
    let config = serde_json::json!({
        "version": app_version,
        "installedAt": now_unix(),
        "installDir": dir.to_string_lossy(),
        "server": server,
        "nickname": nickname,
        "audio": {
            "denoise": options.denoise,
            "inputMode": options.input_mode,
            "inputVolume": options.input_volume.clamp(0, 150),
            "outputVolume": options.output_volume.clamp(0, 150),
        },
        "share": {
            "provider": "relay",
            "signalPort": options.signal_port.clamp(1024, 65535),
            "quality": {
                "resolution": options.share_resolution,
                "frameRate": options.share_fps,
                "bitrateMbps": 0,
                "systemAudio": options.share_audio,
            },
        },
    });
    let path = config_dir.join("install.json");
    let text = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| format!("写入安装配置失败：{e}"))?;
    Ok(path.to_string_lossy().to_string())
}

// ---------- 卸载 ----------

pub fn uninstall(app: &AppHandle, options: UninstallOptions) -> Result<(), String> {
    let dir = PathBuf::from(options.dir.trim().replace('/', "\\"));
    if !dir.is_absolute() {
        return Err("安装目录无效".to_string());
    }
    emit(app, "prepare", 0.0, "", 0, 0, "正在准备卸载…");
    if is_app_running() {
        if options.kill_running {
            kill_app();
            std::thread::sleep(std::time::Duration::from_millis(600));
        } else {
            return Err("RaySpeak 正在运行，请先退出（或勾选强制结束）".to_string());
        }
    }

    emit(app, "shortcut", 30.0, "", 0, 0, "正在移除快捷方式…");
    remove_shortcuts();

    emit(app, "registry", 50.0, "", 0, 0, "正在清理注册表…");
    reg_delete_key(UNINSTALL_KEY);
    reg_delete_value(RUN_KEY, APP_NAME);

    if !options.keep_data {
        emit(app, "config", 70.0, "", 0, 0, "正在清理用户数据…");
        // 旧版本遗留位置（数据现在已经跟着安装目录走，这两处只清残留）
        if let Some(config) = app_config_dir() {
            let _ = std::fs::remove_dir_all(&config);
        }
        if let Some(local) = env_dir("LOCALAPPDATA") {
            // WebView2 的旧缓存目录挂在 identifier 下
            let _ = std::fs::remove_dir_all(local.join(APP_IDENTIFIER));
        }
    }

    emit(app, "files", 85.0, "", 0, 0, "正在删除程序文件…");
    // 先同步删掉除卸载程序自身以外的所有内容：这些文件没有被占用，不依赖辅助进程。
    // 勾了「保留用户数据」时留下 `data`（身份、安装配置、WebView2 设置都在里面）。
    purge_install_dir(&dir, UNINSTALL_EXE, options.keep_data)?;

    emit(app, "done", 100.0, "", 0, 0, "卸载完成");
    // 剩下的只有正在运行的卸载程序自己。交给一个延迟启动的 PowerShell，
    // 等本进程退出后重试删除（exe 句柄释放可能比预想的慢）。
    let script = format!(
        "for ($i = 0; $i -lt 60; $i++) {{ Start-Sleep -Milliseconds 500; try {{ Remove-Item -LiteralPath {} -Recurse -Force -ErrorAction Stop; break }} catch {{ }} }}",
        ps_quote(&dir.to_string_lossy())
    );
    use std::os::windows::process::CommandExt;
    let args = [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script.as_str(),
    ];
    // CREATE_BREAKAWAY_FROM_JOB：调用方在作业对象里时，避免子进程被一起收掉；
    // 但作业不允许脱离时这个标志会让 CreateProcess 直接失败，所以失败后去掉重试一次。
    let spawned = Command::new("powershell")
        .args(args)
        .creation_flags(0x0800_0000 | 0x0100_0000)
        .spawn();
    if spawned.is_err() {
        let _ = Command::new("powershell")
            .args(args)
            .creation_flags(0x0800_0000)
            .spawn();
    }
    Ok(())
}

/// 删除安装目录里除 `keep`（正在运行的卸载程序）以外的所有内容。
/// `keep_data` 为 true 时跳过 `data` 子目录（用户身份、安装配置、WebView2 设置）。
fn purge_install_dir(dir: &Path, keep: &str, keep_data: bool) -> Result<(), String> {
    let entries = std::fs::read_dir(dir).map_err(|e| format!("无法读取安装目录：{e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().to_string();
        if name.eq_ignore_ascii_case(keep) {
            continue;
        }
        if keep_data && name.eq_ignore_ascii_case("data") {
            continue;
        }
        let path = entry.path();
        let result = if path.is_dir() {
            std::fs::remove_dir_all(&path)
        } else {
            std::fs::remove_file(&path)
        };
        result.map_err(|e| format!("无法删除 {}：{e}", path.display()))?;
    }
    Ok(())
}

// ---------- 启动 / 打开目录 ----------

pub fn launch_app(dir: &str) -> Result<(), String> {
    let exe = PathBuf::from(dir).join(APP_EXE);
    if !exe.is_file() {
        return Err(format!("找不到 {}", exe.display()));
    }
    Command::new(&exe)
        .spawn()
        .map_err(|e| format!("启动失败：{e}"))?;
    Ok(())
}

pub fn open_in_explorer(path: &str) -> Result<(), String> {
    Command::new("explorer")
        .arg(path)
        .spawn()
        .map_err(|e| format!("无法打开目录：{e}"))?;
    Ok(())
}
