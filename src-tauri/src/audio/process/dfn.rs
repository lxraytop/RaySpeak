use super::Processor;
use crate::audio::capture::Frame;

/// 方案 B 的插槽（DeepFilterNet3）。刻意不实现：主线用 veRTC AINS，
/// 这里只保证「换降噪模型」不需要改动流水线。
///
/// 真正接入时：在 Cargo.toml 增加 `deep_filter`（tract，纯 Rust），
/// 在 `AudioService::build_chain` 里按配置替换掉 `NoopProcessor`。
#[allow(dead_code)]
pub struct DeepFilterNetProcessor;

impl Processor for DeepFilterNetProcessor {
    fn process(&mut self, _frame: &mut Frame) {
        // 未实现：不改变帧，等价于直通。
    }

    fn name(&self) -> &'static str {
        "deepfilternet"
    }
}
