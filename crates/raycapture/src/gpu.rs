//! GPU 适配器与显示器输出枚举。
//!
//! 屏幕采集和硬件编码可能落在**不同的物理 GPU** 上：笔记本常见的情况是
//! 桌面输出挂在 Intel 核显（适配器 0），而 NVENC 只认 NVIDIA 独显（适配器 1，
//! 且该适配器没有任何输出）。这个模块把拓扑摸清楚，让上层决定走零拷贝还是 CPU 中转。

use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput1,
};

use crate::error::{CaptureError, Result};

/// NVIDIA 的 PCI 厂商 ID。
pub const VENDOR_NVIDIA: u32 = 0x10de;
/// Intel 的 PCI 厂商 ID。
pub const VENDOR_INTEL: u32 = 0x8086;
/// AMD 的 PCI 厂商 ID。
pub const VENDOR_AMD: u32 = 0x1002;

#[derive(Debug, Clone)]
pub struct AdapterInfo {
    /// DXGI 枚举序号。
    pub index: u32,
    pub name: String,
    pub vendor_id: u32,
    pub device_id: u32,
    /// 独立显存字节数；核显通常为 0。
    pub dedicated_memory: u64,
}

impl AdapterInfo {
    pub fn is_nvidia(&self) -> bool {
        self.vendor_id == VENDOR_NVIDIA
    }
}

#[derive(Debug, Clone)]
pub struct OutputInfo {
    /// 全局输出序号（跨适配器连续编号）。
    pub index: u32,
    /// 所属适配器的枚举序号。
    pub adapter_index: u32,
    pub name: String,
    pub width: u32,
    pub height: u32,
    /// 是否是当前桌面的一部分。虚拟显示器（向日葵、MuMu 等）通常为 false。
    pub attached_to_desktop: bool,
}

/// 枚举所有 GPU 适配器。
pub fn list_adapters() -> Result<Vec<AdapterInfo>> {
    unsafe {
        let factory: IDXGIFactory1 =
            CreateDXGIFactory1().map_err(|e| CaptureError::Dxgi(format!("CreateDXGIFactory1: {e}")))?;
        let mut out = Vec::new();
        for index in 0..16u32 {
            let Ok(adapter) = factory.EnumAdapters1(index) else { break };
            let desc = adapter
                .GetDesc1()
                .map_err(|e| CaptureError::Dxgi(format!("GetDesc1: {e}")))?;
            out.push(AdapterInfo {
                index,
                name: wide_to_string(&desc.Description),
                vendor_id: desc.VendorId,
                device_id: desc.DeviceId,
                dedicated_memory: desc.DedicatedVideoMemory as u64,
            });
        }
        Ok(out)
    }
}

/// 枚举所有显示器输出。
pub fn list_outputs() -> Result<Vec<OutputInfo>> {
    unsafe {
        let factory: IDXGIFactory1 =
            CreateDXGIFactory1().map_err(|e| CaptureError::Dxgi(format!("CreateDXGIFactory1: {e}")))?;
        let mut out = Vec::new();
        let mut global = 0u32;
        for ai in 0..16u32 {
            let Ok(adapter) = factory.EnumAdapters1(ai) else { break };
            for oi in 0..16u32 {
                let Ok(output) = adapter.EnumOutputs(oi) else { break };
                let Ok(desc) = output.GetDesc() else { continue };
                out.push(OutputInfo {
                    index: global,
                    adapter_index: ai,
                    name: wide_to_string(&desc.DeviceName),
                    width: (desc.DesktopCoordinates.right - desc.DesktopCoordinates.left) as u32,
                    height: (desc.DesktopCoordinates.bottom - desc.DesktopCoordinates.top) as u32,
                    attached_to_desktop: desc.AttachedToDesktop.as_bool(),
                });
                global += 1;
            }
        }
        Ok(out)
    }
}

/// 采集拓扑：采集用哪个适配器/输出，编码用哪个适配器。
#[derive(Debug, Clone)]
pub struct Topology {
    pub capture_adapter: IDXGIAdapter1,
    pub capture_output: IDXGIOutput1,
    pub encode_adapter: IDXGIAdapter1,
    /// 采集与编码是否在同一张 GPU 上。为 true 时可以走全显存零拷贝。
    pub same_adapter: bool,
    pub output_index: u32,
}

unsafe impl Send for Topology {}
unsafe impl Sync for Topology {}

impl Topology {
    /// 自动选择拓扑：`output_index` 为 `None` 时取第一个已连接桌面的输出。
    ///
    /// 编码适配器优先选 NVIDIA；找不到时返回 [`CaptureError::NoNvencAdapter`]。
    pub fn detect(output_index: Option<u32>) -> Result<Self> {
        unsafe {
            let factory: IDXGIFactory1 = CreateDXGIFactory1()
                .map_err(|e| CaptureError::Dxgi(format!("CreateDXGIFactory1: {e}")))?;

            let mut nvidia: Option<IDXGIAdapter1> = None;
            let mut picked: Option<(u32, IDXGIAdapter1, IDXGIOutput1)> = None;
            let mut global = 0u32;

            for ai in 0..16u32 {
                let Ok(adapter) = factory.EnumAdapters1(ai) else { break };
                let desc = adapter
                    .GetDesc1()
                    .map_err(|e| CaptureError::Dxgi(format!("GetDesc1: {e}")))?;
                if desc.VendorId == VENDOR_NVIDIA && nvidia.is_none() {
                    nvidia = Some(adapter.clone());
                }
                for oi in 0..16u32 {
                    let Ok(output) = adapter.EnumOutputs(oi) else { break };
                    let Ok(odesc) = output.GetDesc() else { continue };
                    let this = global;
                    global += 1;
                    let wanted = match output_index {
                        Some(want) => want == this,
                        None => odesc.AttachedToDesktop.as_bool(),
                    };
                    if !wanted || picked.is_some() {
                        continue;
                    }
                    let Ok(o1) = output.cast::<IDXGIOutput1>() else { continue };
                    picked = Some((this, adapter.clone(), o1));
                }
            }

            let (index, capture_adapter, capture_output) = match picked {
                Some(v) => v,
                None => match output_index {
                    Some(i) => return Err(CaptureError::OutputNotFound(i)),
                    None => return Err(CaptureError::NoAttachedOutput),
                },
            };
            let encode_adapter = nvidia.ok_or(CaptureError::NoNvencAdapter)?;

            let same_adapter = {
                let a = capture_adapter
                    .GetDesc1()
                    .map_err(|e| CaptureError::Dxgi(format!("GetDesc1: {e}")))?;
                let b = encode_adapter
                    .GetDesc1()
                    .map_err(|e| CaptureError::Dxgi(format!("GetDesc1: {e}")))?;
                a.AdapterLuid == b.AdapterLuid
            };

            Ok(Topology { capture_adapter, capture_output, encode_adapter, same_adapter, output_index: index })
        }
    }
}

use windows::core::Interface;

fn wide_to_string(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}
