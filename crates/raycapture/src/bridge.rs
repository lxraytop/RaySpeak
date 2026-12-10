//! 帧中转：把采集到的 D3D11 纹理送到编码器能吃的纹理上。
//!
//! 两条路径，运行时自动选择：
//!
//! - **零拷贝（同一张 GPU）**：采集与编码适配器相同时，直接 `CopyResource`
//!   （显存内拷贝，不占 CPU）。
//! - **CPU 中转（跨适配器）**：笔记本常见拓扑——桌面输出挂在 Intel 核显，
//!   NVENC 只认 NVIDIA 独显。跨适配器共享纹理在实测中全部不可用
//!   （`NTHANDLE`、`NTHANDLE|SHARED`、旧式 `SHARED` 三种组合都失败），
//!   所以必须走一次 CPU：
//!   `staging 纹理 → Map 读回 → 按行 memcpy → 目标 GPU UpdateSubresource`。
//!   1920×1200 实测 **1.64 ms/帧**，60fps 预算 16.6ms，完全够用。

use std::ffi::c_void;

use windows::Win32::Graphics::Direct3D11::{
    ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_BIND_SHADER_RESOURCE,
    D3D11_CPU_ACCESS_READ, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_TEXTURE2D_DESC,
    D3D11_USAGE, D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};

use crate::error::{CaptureError, Result};

/// 帧走哪条路。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FramePath {
    /// 采集与编码在同一张 GPU 上，全程显存。
    ZeroCopy,
    /// 跨适配器，每帧一次 CPU 往返。
    CpuBridge,
}

impl FramePath {
    pub fn describe(&self) -> &'static str {
        match self {
            FramePath::ZeroCopy => "零拷贝（同一 GPU，显存内 CopyResource）",
            FramePath::CpuBridge => "CPU 中转（跨适配器，staging 读回 + UpdateSubresource）",
        }
    }
}

fn texture_desc(width: u32, height: u32, usage: D3D11_USAGE, bind: u32, cpu: u32) -> D3D11_TEXTURE2D_DESC {
    D3D11_TEXTURE2D_DESC {
        Width: width,
        Height: height,
        MipLevels: 1,
        ArraySize: 1,
        Format: DXGI_FORMAT_B8G8R8A8_UNORM,
        SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
        Usage: usage,
        BindFlags: bind,
        CPUAccessFlags: cpu,
        MiscFlags: 0,
    }
}

fn create_texture(device: &ID3D11Device, desc: &D3D11_TEXTURE2D_DESC) -> Result<ID3D11Texture2D> {
    unsafe {
        let mut out: Option<ID3D11Texture2D> = None;
        device
            .CreateTexture2D(desc, None, Some(&mut out))
            .map_err(|e| CaptureError::D3d11(format!("CreateTexture2D: {e}")))?;
        out.ok_or_else(|| CaptureError::D3d11("CreateTexture2D 没有返回纹理".into()))
    }
}

/// 帧中转器。构造时决定路径，之后每帧调 [`Self::transfer`]。
pub struct FrameBridge {
    path: FramePath,
    src_ctx: ID3D11DeviceContext,
    dst_ctx: ID3D11DeviceContext,
    /// 跨适配器时才有的 staging 纹理。
    staging: Option<ID3D11Texture2D>,
    /// 编码器注册的纹理（两条路径都指向它）。
    target: ID3D11Texture2D,
    /// 跨适配器时的行缓冲。
    flat: Vec<u8>,
    row_bytes: usize,
    #[allow(dead_code)]
    width: u32,
    height: u32,
}

// 同理：设备上下文只被一个线程独占使用。
unsafe impl Send for FrameBridge {}

impl FrameBridge {
    /// `same_adapter` 为 true 时走零拷贝，否则建 staging 走 CPU 中转。
    pub fn new(
        same_adapter: bool,
        src_ctx: ID3D11DeviceContext,
        dst_device: &ID3D11Device,
        dst_ctx: ID3D11DeviceContext,
        width: u32,
        height: u32,
    ) -> Result<Self> {
        let row_bytes = width as usize * 4;
        if same_adapter {
            let target = create_texture(
                dst_device,
                &texture_desc(width, height, D3D11_USAGE_DEFAULT, D3D11_BIND_SHADER_RESOURCE.0 as u32, 0),
            )?;
            return Ok(FrameBridge {
                path: FramePath::ZeroCopy,
                src_ctx,
                dst_ctx,
                staging: None,
                target,
                flat: Vec::new(),
                row_bytes,
                width,
                height,
            });
        }

        // 跨适配器：staging 必须在**采集侧**设备上创建，否则 Map 读不回来。
        let src_device = unsafe { src_ctx.GetDevice() }
            .map_err(|e| CaptureError::D3d11(format!("GetDevice: {e}")))?;
        let staging = create_texture(
            &src_device,
            &texture_desc(width, height, D3D11_USAGE_STAGING, 0, D3D11_CPU_ACCESS_READ.0 as u32),
        )?;
        let target = create_texture(
            dst_device,
            &texture_desc(width, height, D3D11_USAGE_DEFAULT, D3D11_BIND_SHADER_RESOURCE.0 as u32, 0),
        )?;
        Ok(FrameBridge {
            path: FramePath::CpuBridge,
            src_ctx,
            dst_ctx,
            staging: Some(staging),
            target,
            flat: vec![0u8; row_bytes * height as usize],
            row_bytes,
            width,
            height,
        })
    }

    pub fn path(&self) -> FramePath {
        self.path
    }

    /// 编码器要注册的纹理。
    pub fn target(&self) -> &ID3D11Texture2D {
        &self.target
    }

    /// 把一帧桌面纹理搬到目标纹理上，返回耗时（毫秒）。
    pub fn transfer(&mut self, desktop: &ID3D11Texture2D) -> Result<f64> {
        let start = std::time::Instant::now();
        match self.path {
            FramePath::ZeroCopy => unsafe {
                self.src_ctx.CopyResource(&self.target, desktop);
            },
            FramePath::CpuBridge => {
                let staging = self
                    .staging
                    .as_ref()
                    .ok_or_else(|| CaptureError::D3d11("CPU 中转路径缺少 staging 纹理".into()))?;
                unsafe {
                    self.src_ctx.CopyResource(staging, desktop);
                    let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
                    self.src_ctx
                        .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                        .map_err(|e| CaptureError::D3d11(format!("Map staging: {e}")))?;
                    let pitch = mapped.RowPitch as usize;
                    let src = std::slice::from_raw_parts(
                        mapped.pData as *const u8,
                        pitch * self.height as usize,
                    );
                    // RowPitch 通常是 4 字节对齐的 width*4，但不保证相等（某些驱动会补齐到
                    // 更大的边界），所以必须按行拷贝而不是整块 memcpy。
                    for y in 0..self.height as usize {
                        self.flat[y * self.row_bytes..(y + 1) * self.row_bytes]
                            .copy_from_slice(&src[y * pitch..y * pitch + self.row_bytes]);
                    }
                    self.src_ctx.Unmap(staging, 0);

                    self.dst_ctx.UpdateSubresource(
                        &self.target,
                        0,
                        None,
                        self.flat.as_ptr() as *const c_void,
                        self.row_bytes as u32,
                        (self.row_bytes * self.height as usize) as u32,
                    );
                }
            }
        }
        Ok(start.elapsed().as_secs_f64() * 1000.0)
    }
}
