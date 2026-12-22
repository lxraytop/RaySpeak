// RaySpeak 安装程序：自解压外壳。
//
// 同一个可执行文件有两种模式：
// - 默认（安装）：从自身尾部读出载荷，解压安装、写配置、注册卸载项；
// - `--uninstall`（卸载）：安装目录里的 Uninstall RaySpeak.exe 被「应用和功能」调用。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod install;
mod payload;

use tauri::{AppHandle, Manager, State};

use install::{InstallOptions, UninstallOptions};

struct Mode {
    uninstall: bool,
}

#[tauri::command]
fn bootstrap(state: State<'_, Mode>) -> Result<install::Bootstrap, String> {
    let uninstall = state.uninstall;
    let payload = payload::Payload::open_self()?;
    let exe = std::env::current_exe().ok();
    // 卸载模式优先用「自己所在的目录」，这样即便注册表被清理也能卸载。
    let uninstall_dir = if uninstall {
        exe.as_ref()
            .and_then(|path| path.parent())
            .map(|dir| dir.to_string_lossy().to_string())
            .or_else(install::installed_dir)
    } else {
        install::installed_dir()
    };
    let (has_payload, files, bytes, app_version) = match &payload {
        Some(p) => (
            true,
            p.index.entries.len(),
            p.total_original,
            p.index.app_version.clone(),
        ),
        None => (false, 0, 0, String::new()),
    };
    Ok(install::Bootstrap {
        mode: if uninstall { "uninstall" } else { "install" }.to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        app_version,
        default_dir: install::default_install_dir().to_string_lossy().to_string(),
        existing_dir: if uninstall { None } else { install::installed_dir() },
        existing_version: if uninstall { None } else { install::installed_version() },
        existing_server: if uninstall { None } else { install::existing_server() },
        has_payload,
        payload_files: files,
        payload_bytes: bytes,
        app_running: install::is_app_running(),
        default_server: install::DEFAULT_SERVER.to_string(),
        uninstall_dir,
    })
}

#[tauri::command]
async fn check_dir(path: String) -> Result<install::DirCheck, String> {
    tauri::async_runtime::spawn_blocking(move || install::check_dir(&path))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn pick_dir(app: AppHandle, start: Option<String>) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let handle = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut builder = handle.dialog().file().set_title("选择安装位置");
        if let Some(start) = start.filter(|value| !value.trim().is_empty()) {
            builder = builder.set_directory(start);
        }
        builder.blocking_pick_folder()
    })
    .await
    .map_err(|e| e.to_string())?;
    match picked {
        Some(path) => Ok(Some(
            path.into_path()
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .to_string(),
        )),
        None => Ok(None),
    }
}

#[tauri::command]
async fn start_install(app: AppHandle, options: InstallOptions) -> Result<install::Summary, String> {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || install::install(&handle, options))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn start_uninstall(app: AppHandle, options: UninstallOptions) -> Result<(), String> {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || install::uninstall(&handle, options))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn launch_app(dir: String) -> Result<(), String> {
    install::launch_app(&dir)
}

#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    install::open_in_explorer(&path)
}

#[tauri::command]
fn window_minimize(app: AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.minimize();
    }
}

#[tauri::command]
fn window_close(app: AppHandle) {
    app.exit(0);
}

/// 安装器自己的 WebView2 数据目录。
///
/// 放临时目录而不是 `%LOCALAPPDATA%\gg.rayspeak.installer`：安装器只跑一次，
/// 留在 C 盘用户目录会永久占 30+ MB。每次启动先清上次残留，退出时再删一次。
fn webview_data_dir() -> std::path::PathBuf {
    std::env::temp_dir().join("rayspeak-setup-webview")
}

fn main() {
    let uninstall = std::env::args().any(|arg| arg == "--uninstall")
        || std::env::current_exe()
            .ok()
            .and_then(|path| path.file_name().map(|name| name.to_string_lossy().to_string()))
            .map(|name| name.eq_ignore_ascii_case(install::UNINSTALL_EXE))
            .unwrap_or(false);

    let data_dir = webview_data_dir();
    // 上次退出时没删干净的残留（WebView2 子进程释放文件有延迟）
    let _ = std::fs::remove_dir_all(&data_dir);
    let _ = std::fs::create_dir_all(&data_dir);

    let app = tauri::Builder::default()
        // 必须排在最前面：第二个实例启动后直接退出，不再抢 WebView2 数据目录。
        .plugin(tauri_plugin_single_instance::init(|_app, _argv, _cwd| {}))
        .plugin(tauri_plugin_dialog::init())
        .manage(Mode { uninstall })
        .setup(move |app| {
            // 窗口从代码建：tauri.conf.json 里的 dataDirectory 只能是相对
            // localDataDir 的路径（还是 C 盘），只有 builder 能指定绝对路径。
            tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title("RaySpeak 安装程序")
            .inner_size(960.0, 620.0)
            .resizable(false)
            .center()
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .data_directory(data_dir)
            .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            bootstrap,
            check_dir,
            pick_dir,
            start_install,
            start_uninstall,
            launch_app,
            open_path,
            window_minimize,
            window_close
        ])
        .build(tauri::generate_context!())
        .expect("安装程序启动失败");

    app.run(|_app, event| {
        if let tauri::RunEvent::Exit = event {
            let _ = std::fs::remove_dir_all(webview_data_dir());
        }
    });
}
