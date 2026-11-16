//! 帧级处理链。veRTC 只负责采集，降噪由本地处理器完成。

pub mod dfn;
pub mod filters;
pub mod rnnoise;

use crate::audio::capture::Frame;

/// 降噪参数，两种本地模型共用；不支持的字段由各处理器忽略。
#[derive(Debug, Clone, Copy)]
pub struct DenoiseParams {
    /// 干湿比：1.0 全降噪，0.0 直通
    pub mix: f32,
    /// DFN 最大衰减（dB）；>= 100 不限制
    pub atten_db: f32,
    /// DFN 后置滤波
    pub post_filter: bool,
}

impl Default for DenoiseParams {
    fn default() -> Self {
        Self {
            mix: 1.0,
            atten_db: 100.0,
            post_filter: true,
        }
    }
}

pub trait Processor: Send {
    fn process(&mut self, frame: &mut Frame);
    /// 运行中更新参数，必须足够轻量（配置变化时调用，不是每帧）。
    fn set_params(&mut self, _params: DenoiseParams) {}
}

#[derive(Default)]
pub struct Chain {
    processors: Vec<Box<dyn Processor>>,
}

impl Chain {
    pub fn new() -> Self {
        Self {
            processors: Vec::new(),
        }
    }

    pub fn push(&mut self, processor: Box<dyn Processor>) {
        self.processors.push(processor);
    }

    pub fn process(&mut self, frame: &mut Frame) {
        for processor in self.processors.iter_mut() {
            processor.process(frame);
        }
    }

    pub fn set_params(&mut self, params: DenoiseParams) {
        for processor in self.processors.iter_mut() {
            processor.set_params(params);
        }
    }

    pub fn is_empty(&self) -> bool {
        self.processors.is_empty()
    }
}
