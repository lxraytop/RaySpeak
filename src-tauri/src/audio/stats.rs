use serde::Serialize;

/// 字段语义与旧版 `AudioStats` 保持一致：前端绿圈、设置页电平条都依赖它。
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AudioStats {
    pub mic_active: bool,
    pub mic_device: Option<String>,
    pub mic_rate: u32,
    pub mic_level_db: f32,
    pub mic_gate: bool,
    pub mic_frames: u64,
    pub mic_overruns: u64,
    /// 生效的降噪：off / rnnoise / dfn
    pub denoise: String,
    /// 采集启动失败的原因；成功时为 None
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioStatus {
    pub error: Option<String>,
    pub volc: crate::audio_volc::VolcStatus,
}
