//! 错误类型。

use thiserror::Error;

pub type Result<T> = std::result::Result<T, CaptureError>;

#[derive(Debug, Error)]
pub enum CaptureError {
    #[error("DXGI 初始化失败：{0}")]
    Dxgi(String),

    #[error("没有找到已连接桌面的输出（显示器）")]
    NoAttachedOutput,

    #[error("指定的输出索引 {0} 不存在或未连接桌面")]
    OutputNotFound(u32),

    #[error("没有找到支持 NVENC 的 NVIDIA 适配器")]
    NoNvencAdapter,

    #[error("NVENC 不可用：{0}")]
    Nvenc(String),

    #[error("D3D11 操作失败：{0}")]
    D3d11(String),

    #[error("编码失败：{0}")]
    Encode(String),

    #[error("采集会话已失效（桌面分辨率变化 / 切换显示器 / 锁屏），需要重建：{0}")]
    AccessLost(String),

    #[error("窗口 {0:#x} 不存在或已关闭")]
    WindowNotFound(isize),

    #[error("窗口采集失败：{0}")]
    WindowCapture(String),

    #[error("采集来源已结束：{0}")]
    SourceEnded(String),

    #[error("不支持的参数：{0}")]
    InvalidArgument(String),
}
