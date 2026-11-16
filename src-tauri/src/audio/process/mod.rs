//! 帧级处理链。veRTC 链路的降噪/3A 在 SDK 内部完成，这里只保留本地开关。

pub mod dfn;
pub mod filters;
pub mod noop;

use crate::audio::capture::Frame;

pub trait Processor: Send {
    fn process(&mut self, frame: &mut Frame);
    fn name(&self) -> &'static str;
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

    pub fn names(&self) -> Vec<&'static str> {
        self.processors.iter().map(|item| item.name()).collect()
    }
}
