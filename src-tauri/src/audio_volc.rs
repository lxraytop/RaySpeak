//! 火山 veRTC 运行库定位与 shim 声明。
//!
//! SDK 不入库：`VolcEngineRTC.dll` 及其模型目录由 `scripts/volc-fetch.mjs` 放到
//! `resources/volc/`。构建期缺少导入库时 `shim/volc_audio.cc` 不参与编译，
//! 这里的桩函数会让采集层直接回退到 WebView。
//!
//! DLL 用 `LOAD_WITH_ALTERED_SEARCH_PATH` 按绝对路径加载：依赖的
//! `RTCFFmpeg.dll` / `pthreadVC2.dll` 与 `AUDIO_MODEL/` 都跟随该目录，
//! 同时避免把火山库塞进系统 PATH。

use std::os::raw::{c_char, c_int, c_void};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub type FrameCallback = extern "C" fn(*const f32, c_int, c_int, c_int, i64, *mut c_void);

#[cfg(volc_sdk)]
extern "C" {
    fn rs_volc_init(app_id: *const c_char) -> *mut c_void;
    fn rs_volc_set_callback(handle: *mut c_void, cb: FrameCallback, user: *mut c_void);
    fn rs_volc_start(handle: *mut c_void, ans_mode: c_int) -> c_int;
    fn rs_volc_stop(handle: *mut c_void) -> c_int;
    fn rs_volc_set_ans(handle: *mut c_void, mode: c_int) -> c_int;
    fn rs_volc_list_devices(handle: *mut c_void, out: *mut c_char, capacity: c_int) -> c_int;
    fn rs_volc_set_device(handle: *mut c_void, device_id: *const c_char) -> c_int;
    fn rs_volc_set_gain(handle: *mut c_void, percent: c_int) -> c_int;
    fn rs_volc_destroy(handle: *mut c_void);
}

#[cfg(not(volc_sdk))]
mod stubs {
    use super::*;
    pub unsafe extern "C" fn rs_volc_init(_: *const c_char) -> *mut c_void {
        std::ptr::null_mut()
    }
    pub unsafe extern "C" fn rs_volc_set_callback(_: *mut c_void, _: FrameCallback, _: *mut c_void) {}
    pub unsafe extern "C" fn rs_volc_start(_: *mut c_void, _: c_int) -> c_int {
        -1
    }
    pub unsafe extern "C" fn rs_volc_stop(_: *mut c_void) -> c_int {
        -1
    }
    pub unsafe extern "C" fn rs_volc_set_ans(_: *mut c_void, _: c_int) -> c_int {
        -1
    }
    pub unsafe extern "C" fn rs_volc_list_devices(
        _: *mut c_void,
        _: *mut c_char,
        _: c_int,
    ) -> c_int {
        -1
    }
    pub unsafe extern "C" fn rs_volc_set_device(_: *mut c_void, _: *const c_char) -> c_int {
        -1
    }
    pub unsafe extern "C" fn rs_volc_set_gain(_: *mut c_void, _: c_int) -> c_int {
        -1
    }
    pub unsafe extern "C" fn rs_volc_destroy(_: *mut c_void) {}
}

#[cfg(not(volc_sdk))]
pub use stubs::*;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VolcStatus {
    /// 构建期是否带上了 veRTC 导入库
    pub compiled: bool,
    /// 运行期是否找到并加载了 VolcEngineRTC.dll
    pub dll_loaded: bool,
    /// 是否配置了 AppId（只回布尔值，绝不回传内容）
    pub app_id: bool,
    pub error: Option<String>,
}

static DLL: OnceLock<Result<usize, String>> = OnceLock::new();

pub fn compiled() -> bool {
    cfg!(volc_sdk)
}

/// 支持的加载位置：显式环境变量 → 安装目录 → 资源目录 → 开发目录。
pub fn candidates(resource_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(value) = std::env::var("RAYSPEAK_VOLC_DIR") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            dirs.push(PathBuf::from(trimmed));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            dirs.push(parent.join("volc"));
        }
    }
    if let Some(resources) = resource_dir {
        dirs.push(resources.join("volc"));
    }
    dirs.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources").join("volc"));
    dirs
}

fn sdk_dir(resource_dir: Option<&Path>) -> Option<PathBuf> {
    candidates(resource_dir)
        .into_iter()
        .find(|dir| dir.join("VolcEngineRTC.dll").is_file())
}

pub fn app_id(resource_dir: Option<&Path>) -> Option<String> {
    if let Ok(value) = std::env::var("RAYSPEAK_VOLC_APPID") {
        let trimmed = value.trim().to_string();
        if !trimmed.is_empty() {
            return Some(trimmed);
        }
    }
    // 本地未入库文件：<volc>/appid.txt，仅取第一行非空内容。
    let dir = sdk_dir(resource_dir)?;
    let text = std::fs::read_to_string(dir.join("appid.txt")).ok()?;
    let line = text.lines().map(str::trim).find(|line| !line.is_empty())?;
    Some(line.to_string())
}

fn load_dll(resource_dir: Option<&Path>) -> Result<PathBuf, String> {
    let dir = sdk_dir(resource_dir)
        .ok_or_else(|| "未找到 VolcEngineRTC.dll（先运行 npm run volc:fetch）".to_string())?;
    if !compiled() {
        return Err("当前构建未包含火山 veRTC 支持".to_string());
    }
    let result = DLL.get_or_init(|| {
        let path = dir.join("VolcEngineRTC.dll");
        let wide: Vec<u16> = path
            .as_os_str()
            .to_string_lossy()
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        #[cfg(windows)]
        {
            use windows::core::PCWSTR;
            use windows::Win32::System::LibraryLoader::{LoadLibraryExW, LOAD_WITH_ALTERED_SEARCH_PATH};
            match unsafe {
                LoadLibraryExW(
                    PCWSTR(wide.as_ptr()),
                    None,
                    LOAD_WITH_ALTERED_SEARCH_PATH,
                )
            } {
                Ok(module) => Ok(module.0 as usize),
                Err(error) => Err(format!("加载 VolcEngineRTC.dll 失败：{error}")),
            }
        }
        #[cfg(not(windows))]
        {
            let _ = wide;
            Err("火山 veRTC 仅支持 Windows".to_string())
        }
    });
    result.as_ref().map(|_| dir.clone()).map_err(|error| error.clone())
}

pub fn status(resource_dir: Option<&Path>) -> VolcStatus {
    let app_id = app_id(resource_dir).is_some();
    match load_dll(resource_dir) {
        Ok(_) => VolcStatus {
            compiled: compiled(),
            dll_loaded: true,
            app_id,
            error: None,
        },
        Err(error) => VolcStatus {
            compiled: compiled(),
            dll_loaded: false,
            app_id,
            error: Some(error),
        },
    }
}

/// AppId 缺失时返回 None，调用方据此回退 WebView。
pub fn available(resource_dir: Option<&Path>) -> Option<String> {
    let id = app_id(resource_dir)?;
    load_dll(resource_dir).ok()?;
    Some(id)
}

pub struct Engine {
    handle: *mut c_void,
}

// 句柄只在采集线程内创建/使用；SDK 回调线程由 C++ 侧保证。
unsafe impl Send for Engine {}

impl Engine {
    pub fn new(resource_dir: Option<&Path>) -> Result<Self, String> {
        let app_id = available(resource_dir)
            .ok_or_else(|| "火山采集不可用：缺少 SDK 或 AppId".to_string())?;
        let c_appid = std::ffi::CString::new(app_id).map_err(|_| "AppId 非法".to_string())?;
        let handle = unsafe { rs_volc_init(c_appid.as_ptr()) };
        if handle.is_null() {
            return Err("createRTCEngine 失败".to_string());
        }
        Ok(Self { handle })
    }

    pub fn set_callback(&mut self, callback: FrameCallback, user: *mut c_void) {
        unsafe { rs_volc_set_callback(self.handle, callback, user) };
    }

    pub fn start(&mut self, ans_mode: i32) -> Result<(), String> {
        let code = unsafe { rs_volc_start(self.handle, ans_mode) };
        if code == 0 {
            Ok(())
        } else {
            Err(format!("startAudioCapture 失败（{code}）"))
        }
    }

    pub fn stop(&mut self) {
        unsafe { rs_volc_stop(self.handle) };
    }

    pub fn set_ans(&mut self, mode: i32) -> Result<(), String> {
        let code = unsafe { rs_volc_set_ans(self.handle, mode) };
        if code == 0 {
            Ok(())
        } else {
            Err(format!("setAnsMode 失败（{code}）"))
        }
    }

    pub fn devices(&mut self) -> Vec<(String, String, bool)> {
        let mut buffer = vec![0u8; 32 * 1024];
        let written = unsafe {
            rs_volc_list_devices(
                self.handle,
                buffer.as_mut_ptr() as *mut c_char,
                buffer.len() as c_int,
            )
        };
        if written <= 0 {
            return Vec::new();
        }
        buffer.truncate(written as usize);
        let text = String::from_utf8_lossy(&buffer);
        text.lines()
            .filter_map(|line| {
                let mut parts = line.split('\t');
                let id = parts.next()?.trim();
                let name = parts.next()?.trim();
                let default = parts.next().map(str::trim) == Some("1");
                if id.is_empty() {
                    return None;
                }
                Some((id.to_string(), name.to_string(), default))
            })
            .collect()
    }

    pub fn select_device(&mut self, id: &str) -> Result<(), String> {
        let value = std::ffi::CString::new(id).map_err(|_| "设备 ID 非法".to_string())?;
        let code = unsafe { rs_volc_set_device(self.handle, value.as_ptr()) };
        if code == 0 {
            Ok(())
        } else {
            Err(format!("切换采集设备失败（{code}）"))
        }
    }

    /// percent: 0..400，100 为原始音量。
    pub fn set_gain(&mut self, percent: i32) {
        unsafe { rs_volc_set_gain(self.handle, percent) };
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        unsafe { rs_volc_destroy(self.handle) };
        self.handle = std::ptr::null_mut();
    }
}
