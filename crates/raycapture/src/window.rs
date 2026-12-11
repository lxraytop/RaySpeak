//! WGC（Windows Graphics Capture）单窗口采集。
//!
//! DXGI Desktop Duplication 的粒度是**显示器**，抓不到「某个窗口」。要按窗口共享只能走
//! WGC：`IGraphicsCaptureItemInterop::CreateForWindow` 拿到窗口的 `GraphicsCaptureItem`，
//! 再用 `Direct3D11CaptureFramePool` 取帧。帧仍然是 D3D11 纹理，所以后面
//! [crate::bridge] 的中转与 NVENC 编码完全复用，不需要第二套编码链路。
//!
//! 三个必须知道的差异：
//!
//! - **WGC 是轮询式的**：没有 `AcquireNextFrame` 那种带超时的等待，没帧时
//!   `TryGetNextFrame` 直接报错。这里用「报错就睡 2ms 再试」模拟超时语义。
//! - **窗口尺寸会变**：窗口一改大小，帧池就得 `Recreate`。这里不去重建帧池，
//!   而是返回 [`CaptureError::AccessLost`]，让上层整条链路重建（和 DXGI 改分辨率同一条路）。
//! - **窗口会消失**：关掉窗口后采集必须停，返回 [`CaptureError::SourceEnded`]，
//!   上层据此结束共享并通知界面，而不是无意义地重试。
//!
//! 帧池用 `CreateFreeThreaded`：采集线程里没有 DispatcherQueue，`Create` 会直接失败。

use std::time::{Duration, Instant};

use windows::core::{BOOL, Interface, PWSTR};
use windows::Graphics::Capture::{
    Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Graphics::SizeInt32;
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11Texture2D};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::System::Threading::{
    GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowLongW, GetWindowTextW, GetWindowThreadProcessId, IsWindow,
    IsWindowVisible, GWL_EXSTYLE, WS_EX_NOREDIRECTIONBITMAP, WS_EX_TOOLWINDOW,
};

use crate::capture::FrameInfo;
use crate::error::{CaptureError, Result};

/// 帧池缓冲数。2 足够：采集线程每帧都立刻搬走。
const POOL_BUFFERS: i32 = 2;
/// 轮询间隔。WGC 没有超时等待，只能自己睡。
const POLL_INTERVAL: Duration = Duration::from_millis(2);
/// 太小的窗口没有共享价值，枚举时直接过滤。
const MIN_WINDOW_SIDE: i32 = 96;

/// 一个可采集的窗口。
#[derive(Debug, Clone)]
pub struct WindowInfo {
    /// 窗口句柄（`isize` 形式，跨 IPC 传得动）。
    pub hwnd: isize,
    pub title: String,
    pub process_id: u32,
    /// 进程可执行文件名，例如 `chrome.exe`。
    pub process_name: String,
    pub width: u32,
    pub height: u32,
}

fn hwnd_of(raw: isize) -> HWND {
    HWND(raw as *mut core::ffi::c_void)
}

/// 窗口的可见边框尺寸（不含阴影）。取不到时返回 `None`。
pub fn window_size(raw: isize) -> Option<(u32, u32)> {
    let hwnd = hwnd_of(raw);
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() {
            return None;
        }
        let mut rect = RECT::default();
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut rect as *mut RECT as *mut core::ffi::c_void,
            std::mem::size_of::<RECT>() as u32,
        )
        .is_err()
        {
            return None;
        }
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        if width <= 0 || height <= 0 {
            return None;
        }
        Some((width as u32, height as u32))
    }
}

/// 窗口所属进程 ID。窗口已销毁时返回 `None`。
pub fn window_process_id(raw: isize) -> Option<u32> {
    let hwnd = hwnd_of(raw);
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        (pid != 0).then_some(pid)
    }
}

fn process_name(pid: u32) -> String {
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return String::new();
        };
        let mut buffer = vec![0u16; 512];
        let mut len = buffer.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buffer.as_mut_ptr()),
            &mut len,
        )
        .is_ok();
        let _ = CloseHandle(handle);
        if !ok {
            return String::new();
        }
        let path = String::from_utf16_lossy(&buffer[..len as usize]);
        path.rsplit('\\').next().unwrap_or(&path).to_string()
    }
}

unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let out = &mut *(lparam.0 as *mut Vec<WindowInfo>);
    if !IsWindowVisible(hwnd).as_bool() {
        return BOOL(1);
    }
    // 工具窗口、通知区图标宿主这类不该出现在列表里。
    let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
    if ex_style & WS_EX_TOOLWINDOW.0 != 0 {
        return BOOL(1);
    }
    // 没有重定向位图的窗口 WGC 抓不到（部分 UWP / 透明窗口）。
    if ex_style & WS_EX_NOREDIRECTIONBITMAP.0 != 0 {
        return BOOL(1);
    }
    let mut title = [0u16; 256];
    let len = GetWindowTextW(hwnd, &mut title);
    if len <= 0 {
        return BOOL(1);
    }
    // 被挂起的 UWP 窗口 / 虚拟桌面外的窗口：可见但没有实际画面。
    let mut cloaked = 0u32;
    if DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED,
        &mut cloaked as *mut u32 as *mut core::ffi::c_void,
        std::mem::size_of::<u32>() as u32,
    )
    .is_ok()
        && cloaked != 0
    {
        return BOOL(1);
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == 0 || pid == GetCurrentProcessId() {
        // 自己的窗口不共享：观众会看到自己正在共享的那一页，没有意义。
        return BOOL(1);
    }
    let raw = hwnd.0 as isize;
    let Some((width, height)) = window_size(raw) else {
        return BOOL(1);
    };
    if (width as i32) < MIN_WINDOW_SIDE || (height as i32) < MIN_WINDOW_SIDE {
        return BOOL(1);
    }
    out.push(WindowInfo {
        hwnd: raw,
        title: String::from_utf16_lossy(&title[..len as usize]),
        process_id: pid,
        process_name: process_name(pid),
        width,
        height,
    });
    BOOL(1)
}

/// 枚举所有可采集的窗口（按标题排序，界面直接用）。
pub fn list_windows() -> Result<Vec<WindowInfo>> {
    let mut out: Vec<WindowInfo> = Vec::new();
    unsafe {
        EnumWindows(Some(enum_proc), LPARAM(&mut out as *mut Vec<WindowInfo> as isize))
            .map_err(|e| CaptureError::Dxgi(format!("EnumWindows: {e}")))?;
    }
    out.sort_by(|a, b| a.title.to_lowercase().cmp(&b.title.to_lowercase()));
    Ok(out)
}

/// 单窗口采集器。接口与 [`crate::capture::DesktopDuplicator`] 对齐：
/// [`Self::acquire`] 拿帧、[`Self::release`] 还帧。
pub struct WindowCapturer {
    hwnd: HWND,
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    /// 当前持有的帧。纹理只在帧存活期间有效，所以必须拿着它。
    frame: Option<Direct3D11CaptureFrame>,
    pub width: u32,
    pub height: u32,
}

impl WindowCapturer {
    /// 用**采集侧** D3D11 设备抓指定窗口。
    ///
    /// 设备属于哪个适配器都行：WGC 自己会把窗口内容搬到这张设备的纹理上。
    /// 传采集适配器的设备就能继续复用 [crate::bridge] 的零拷贝 / CPU 中转判断。
    pub fn new(device: &ID3D11Device, window: isize) -> Result<Self> {
        let hwnd = hwnd_of(window);
        unsafe {
            if !IsWindow(Some(hwnd)).as_bool() {
                return Err(CaptureError::WindowNotFound(window));
            }
        }

        let dxgi: IDXGIDevice = device
            .cast()
            .map_err(|e| CaptureError::D3d11(format!("D3D11 设备转 IDXGIDevice: {e}")))?;
        let winrt_device: windows::Graphics::DirectX::Direct3D11::IDirect3DDevice =
            unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }
                .map_err(|e| CaptureError::D3d11(format!("CreateDirect3D11DeviceFromDXGIDevice: {e}")))?
                .cast()
                .map_err(|e| CaptureError::D3d11(format!("WinRT 设备类型不匹配: {e}")))?;

        let interop: IGraphicsCaptureItemInterop =
            windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
                .map_err(|e| CaptureError::Dxgi(format!("取 GraphicsCaptureItem 工厂失败：{e}")))?;
        let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(hwnd) }
            .map_err(|e| CaptureError::WindowCapture(format!("CreateForWindow: {e}")))?;
        let size = item
            .Size()
            .map_err(|e| CaptureError::WindowCapture(format!("读取窗口尺寸: {e}")))?;
        if size.Width <= 0 || size.Height <= 0 {
            return Err(CaptureError::WindowCapture("窗口尺寸为 0（可能已最小化）".into()));
        }

        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &winrt_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            POOL_BUFFERS,
            SizeInt32 {
                Width: size.Width,
                Height: size.Height,
            },
        )
        .map_err(|e| {
            CaptureError::WindowCapture(format!(
                "创建帧池失败（需要 Windows 10 2004 及以上）：{e}"
            ))
        })?;

        let session = pool
            .CreateCaptureSession(&item)
            .map_err(|e| CaptureError::WindowCapture(format!("CreateCaptureSession: {e}")))?;
        // 去掉 WGC 默认给窗口描的黄色边框；老系统不支持就保留边框，不影响采集。
        let _ = session.SetIsBorderRequired(false);
        let _ = session.SetIsCursorCaptureEnabled(true);
        session
            .StartCapture()
            .map_err(|e| CaptureError::WindowCapture(format!("StartCapture: {e}")))?;

        Ok(WindowCapturer {
            hwnd,
            pool,
            session,
            frame: None,
            width: size.Width as u32,
            height: size.Height as u32,
        })
    }

    /// 取下一帧。
    ///
    /// - `Ok(Some(..))`：拿到帧，处理完**必须**调 [`Self::release`]。
    /// - `Ok(None)`：超时，窗口内容没变化（WGC 同样是变化驱动）。
    /// - `Err(SourceEnded)`：窗口已关闭，采集该停了。
    /// - `Err(AccessLost)`：窗口尺寸变了，需要整条链路重建。
    pub fn acquire(&mut self, timeout_ms: u32) -> Result<Option<(ID3D11Texture2D, FrameInfo)>> {
        if self.frame.is_some() {
            self.release()?;
        }
        let deadline = Instant::now() + Duration::from_millis(timeout_ms as u64);
        loop {
            unsafe {
                if !IsWindow(Some(self.hwnd)).as_bool() {
                    return Err(CaptureError::SourceEnded("窗口已关闭".into()));
                }
            }
            // 没帧时 TryGetNextFrame 直接返回错误，这不是失败，只是「还没有」。
            if let Ok(frame) = self.pool.TryGetNextFrame() {
                let content = frame
                    .ContentSize()
                    .map_err(|e| CaptureError::WindowCapture(format!("ContentSize: {e}")))?;
                if content.Width as u32 != self.width || content.Height as u32 != self.height {
                    // 尺寸变了帧池就失效了：让上层重建整条链路（和 DXGI 改分辨率同一条路）。
                    return Err(CaptureError::AccessLost(format!(
                        "窗口尺寸变化 {}×{} → {}×{}",
                        self.width, self.height, content.Width, content.Height
                    )));
                }
                let surface = frame
                    .Surface()
                    .map_err(|e| CaptureError::WindowCapture(format!("Surface: {e}")))?;
                let access: IDirect3DDxgiInterfaceAccess = surface
                    .cast()
                    .map_err(|e| CaptureError::WindowCapture(format!("取 DXGI 接口: {e}")))?;
                let texture: ID3D11Texture2D = unsafe { access.GetInterface() }
                    .map_err(|e| CaptureError::WindowCapture(format!("取 D3D11 纹理: {e}")))?;
                self.frame = Some(frame);
                return Ok(Some((
                    texture,
                    FrameInfo {
                        // WGC 不报告呈现时间与累积帧数，节流由采集线程自己做。
                        last_present_time: 0,
                        accumulated_frames: 1,
                        pointer_visible: false,
                        pointer_position: (0, 0),
                        dirty_rect_count: 0,
                    },
                )));
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            std::thread::sleep(POLL_INTERVAL);
        }
    }

    /// 归还当前帧。下一帧之前必须归还，否则帧池会耗尽。
    pub fn release(&mut self) -> Result<()> {
        if let Some(frame) = self.frame.take() {
            let _ = frame.Close();
        }
        Ok(())
    }
}

// 帧池与会话只被采集线程独占使用。
unsafe impl Send for WindowCapturer {}

impl Drop for WindowCapturer {
    fn drop(&mut self) {
        let _ = self.release();
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}
