//! 帧级处理链。veRTC 只负责采集，降噪由本地处理器完成。

pub mod dfn;
pub mod filters;
pub mod rnnoise;

use crate::audio::capture::Frame;

pub trait Processor: Send {
    fn process(&mut self, frame: &mut Frame);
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

    pub fn is_empty(&self) -> bool {
        self.processors.is_empty()
    }
}
