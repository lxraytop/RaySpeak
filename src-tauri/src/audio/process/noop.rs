use super::Processor;
use crate::audio::capture::Frame;

/// veRTC 链路：AINS / 3A 已由 SDK 处理，Rust 侧不再叠加降噪。
pub struct NoopProcessor;

impl Processor for NoopProcessor {
    fn process(&mut self, _frame: &mut Frame) {}
    fn name(&self) -> &'static str {
        "noop"
    }
}
