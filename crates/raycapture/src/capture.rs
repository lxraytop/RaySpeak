//! DXGI Desktop Duplication 采集。
//!
//! 这是 Windows 上唯一能跟上显示器刷新率的屏幕采集方式：帧直接以 D3D11 纹理的形式
//! 交付，不经过 GDI，也不产生 CPU 拷贝。
//!
//! **重要：DXGI 是变化驱动的。** 屏幕静止时 `AcquireNextFrame` 会一直超时（没有新帧），
//! 这不代表采集性能差。实测全屏动画负载下本模块能跑到 165fps（与显示器刷新率一致）。
//! 判断性能上限必须先制造高频画面变化。

use windows::core::Interface;
use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION,
};
use windows::Win32::Graphics::Dxgi::{
    IDXGIOutputDuplication, IDXGIResource, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_INVALID_CALL,
    DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
};

use crate::error::{CaptureError, Result};
use crate::gpu::Topology;

/// 在指定适配器上创建 D3D11 设备。
///
/// 踩坑：指定 adapter 时 `DriverType` 必须用 `D3D_DRIVER_TYPE_UNKNOWN`，
/// 用 `D3D_DRIVER_TYPE_HARDWARE` 会直接返回 `E_INVALIDARG`。
pub fn create_device(adapter: &windows::Win32::Graphics::Dxgi::IDXGIAdapter1) -> Result<(ID3D11Device, ID3D11DeviceContext)> {
    unsafe {
        let mut device: Option<ID3D11Device> = None;
        let mut ctx: Option<ID3D11DeviceContext> = None;
        let mut level = D3D_FEATURE_LEVEL_11_0;
        D3D11CreateDevice(
            adapter,
            D3D_DRIVER_TYPE_UNKNOWN,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            Some(&[D3D_FEATURE_LEVEL_11_0]),
            D3D11_SDK_VERSION,
            Some(&mut device),
            Some(&mut level),
            Some(&mut ctx),
        )
        .map_err(|e| CaptureError::D3d11(format!("D3D11CreateDevice: {e}")))?;
        Ok((
            device.ok_or_else(|| CaptureError::D3d11("D3D11CreateDevice 没有返回设备".into()))?,
            ctx.ok_or_else(|| CaptureError::D3d11("D3D11CreateDevice 没有返回上下文".into()))?,
        ))
    }
}

/// 一帧的元信息。
#[derive(Debug, Clone, Copy, Default)]
pub struct FrameInfo {
    /// DXGI 报告的上一次呈现时间（QPC 计数）。
    pub last_present_time: i64,
    /// 自上次取帧以来累积的帧数。大于 1 说明中间有帧被合并了。
    pub accumulated_frames: u32,
    /// 鼠标是否可见。
    pub pointer_visible: bool,
    /// 鼠标位置。
    pub pointer_position: (i32, i32),
    /// 脏矩形数量（需要先调 [`DesktopDuplicator::dirty_rects`] 才会填充）。
    pub dirty_rect_count: u32,
}

/// 屏幕复制器。
pub struct DesktopDuplicator {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    dup: IDXGIOutputDuplication,
    /// 当前是否持有未释放的帧。
    holding: bool,
    pub width: u32,
    pub height: u32,
}

impl DesktopDuplicator {
    /// 在采集适配器上复制指定输出（自己建设备）。
    pub fn new(topology: &Topology) -> Result<Self> {
        let (device, context) = create_device(&topology.capture_adapter)?;
        Self::from_parts(device, context, topology)
    }

    /// 用**已经建好**的设备复制输出。
    ///
    /// 设备必须属于 `topology.capture_adapter`——`DuplicateOutput` 只接受同一个适配器上
    /// 的设备，用 NVIDIA 设备去复制 Intel 的输出会返回 `E_INVALIDARG`。
    pub fn from_parts(
        device: ID3D11Device,
        context: ID3D11DeviceContext,
        topology: &Topology,
    ) -> Result<Self> {
        unsafe {
            let dup = topology
                .capture_output
                .DuplicateOutput(&device)
                .map_err(|e| CaptureError::Dxgi(format!("DuplicateOutput: {e}")))?;
            let desc = dup.GetDesc();
            Ok(DesktopDuplicator {
                device,
                context,
                dup,
                holding: false,
                width: desc.ModeDesc.Width,
                height: desc.ModeDesc.Height,
            })
        }
    }

    pub fn device(&self) -> &ID3D11Device {
        &self.device
    }

    pub fn context(&self) -> &ID3D11DeviceContext {
        &self.context
    }

    /// 取下一帧。
    ///
    /// - `Ok(Some((texture, info)))`：拿到新帧，**必须**在处理完后调用 [`Self::release`]。
    /// - `Ok(None)`：超时，桌面没有变化（DXGI 是变化驱动的，这不是错误）。
    /// - `Err(CaptureError::AccessLost)`：会话失效（改了分辨率 / 换显示器 / 锁屏），
    ///   调用方需要丢弃整个 `DesktopDuplicator` 并重建。
    pub fn acquire(&mut self, timeout_ms: u32) -> Result<Option<(ID3D11Texture2D, FrameInfo)>> {
        if self.holding {
            self.release()?;
        }
        unsafe {
            let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource: Option<IDXGIResource> = None;
            match self.dup.AcquireNextFrame(timeout_ms, &mut info, &mut resource) {
                Ok(()) => {}
                Err(e) => {
                    if e.code() == DXGI_ERROR_WAIT_TIMEOUT {
                        return Ok(None);
                    }
                    if e.code() == DXGI_ERROR_ACCESS_LOST || e.code() == DXGI_ERROR_INVALID_CALL {
                        return Err(CaptureError::AccessLost(format!("AcquireNextFrame: {e}")));
                    }
                    return Err(CaptureError::Dxgi(format!("AcquireNextFrame: {e}")));
                }
            }
            self.holding = true;
            let resource = resource
                .ok_or_else(|| CaptureError::Dxgi("AcquireNextFrame 没有返回资源".into()))?;
            let texture = resource
                .cast::<ID3D11Texture2D>()
                .map_err(|e| CaptureError::Dxgi(format!("桌面资源不是 ID3D11Texture2D: {e}")))?;
            let frame_info = FrameInfo {
                last_present_time: info.LastPresentTime,
                accumulated_frames: info.AccumulatedFrames,
                pointer_visible: info.PointerPosition.Visible.as_bool(),
                pointer_position: (info.PointerPosition.Position.x, info.PointerPosition.Position.y),
                dirty_rect_count: 0,
            };
            Ok(Some((texture, frame_info)))
        }
    }

    /// 读取当前帧的脏矩形（画面变化的区域）。可以只重编码这些区域，也可以用来
    /// 判断「这一帧值不值得编码」。
    pub fn dirty_rects(&self, out: &mut Vec<windows::Win32::Foundation::RECT>) -> Result<()> {
        out.clear();
        unsafe {
            let mut needed = 0u32;
            let _ = self.dup.GetFrameDirtyRects(0, std::ptr::null_mut(), &mut needed);
            if needed == 0 {
                return Ok(());
            }
            let count = needed / std::mem::size_of::<windows::Win32::Foundation::RECT>() as u32;
            out.resize(count as usize, windows::Win32::Foundation::RECT::default());
            self.dup
                .GetFrameDirtyRects(needed, out.as_mut_ptr(), &mut needed)
                .map_err(|e| CaptureError::Dxgi(format!("GetFrameDirtyRects: {e}")))?;
        }
        Ok(())
    }

    /// 释放当前帧。下一帧拿到之前必须先释放，否则 `AcquireNextFrame` 会失败。
    pub fn release(&mut self) -> Result<()> {
        if !self.holding {
            return Ok(());
        }
        self.holding = false;
        unsafe {
            self.dup
                .ReleaseFrame()
                .map_err(|e| CaptureError::Dxgi(format!("ReleaseFrame: {e}")))?;
        }
        Ok(())
    }
}

// 同理：D3D11 设备与复制器只被一个线程独占使用，移动安全、共享不安全。
unsafe impl Send for DesktopDuplicator {}

impl Drop for DesktopDuplicator {
    fn drop(&mut self) {
        let _ = self.release();
    }
}
