//! WebView 采集占位：PCM 由前端 AudioWorklet 通过 IPC 注入。
//!
//! 这条链路只用于 veRTC 不可用时的回退；AEC/NS/AGC 由 getUserMedia 约束控制，
//! 门控、高通、编码与发包仍然和火山链路共用同一套 Rust 流水线。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use super::{Capture, DeviceInfo, Frame, FRAME_SAMPLES, RATE};

const MAX_QUEUE: usize = RATE as usize * 2;

pub struct WebviewInput {
    queue: Mutex<VecDeque<f32>>,
    ready: Condvar,
    overruns: AtomicU64,
}

impl Default for WebviewInput {
    fn default() -> Self {
        Self {
            queue: Mutex::new(VecDeque::with_capacity(RATE as usize / 2)),
            ready: Condvar::new(),
            overruns: AtomicU64::new(0),
        }
    }
}

impl WebviewInput {
    pub fn push(&self, pcm: &[f32]) {
        let Ok(mut queue) = self.queue.lock() else {
            return;
        };
        if queue.len() + pcm.len() > MAX_QUEUE {
            let excess = queue.len() + pcm.len() - MAX_QUEUE;
            let drop_count = excess.min(queue.len());
            queue.drain(..drop_count);
            self.overruns.fetch_add(1, Ordering::Relaxed);
        }
        queue.extend(pcm.iter().copied());
        drop(queue);
        self.ready.notify_one();
    }

    pub fn clear(&self) {
        if let Ok(mut queue) = self.queue.lock() {
            queue.clear();
        }
    }

    pub fn overruns(&self) -> u64 {
        self.overruns.load(Ordering::Relaxed)
    }
}

pub struct WebviewCapture {
    input: Arc<WebviewInput>,
    pending: VecDeque<f32>,
    gain: f32,
    running: bool,
    ts_us: i64,
    device: Option<String>,
}

impl WebviewCapture {
    pub fn new(input: Arc<WebviewInput>) -> Self {
        Self {
            input,
            pending: VecDeque::with_capacity(FRAME_SAMPLES * 4),
            gain: 1.0,
            running: false,
            ts_us: 0,
            device: None,
        }
    }
}

impl Capture for WebviewCapture {
    fn start(&mut self) -> Result<(), String> {
        self.input.clear();
        self.pending.clear();
        self.running = true;
        Ok(())
    }

    fn stop(&mut self) {
        self.running = false;
        self.pending.clear();
        self.input.clear();
    }

    fn devices(&mut self) -> Result<Vec<DeviceInfo>, String> {
        // 设备枚举与选择由浏览器承担（getUserMedia / enumerateDevices）。
        Ok(Vec::new())
    }

    fn select_device(&mut self, id: &str) -> Result<(), String> {
        let id = id.trim();
        self.device = if id.is_empty() {
            None
        } else {
            Some(id.to_string())
        };
        Ok(())
    }

    fn set_gain(&mut self, gain: f32) {
        self.gain = gain.clamp(0.0, 2.0);
    }

    fn poll(&mut self, timeout: Duration) -> Option<Frame> {
        if !self.running {
            return None;
        }
        let deadline = Instant::now() + timeout;
        loop {
            if self.pending.len() < FRAME_SAMPLES {
                if let Ok(mut queue) = self.input.queue.lock() {
                    while self.pending.len() < FRAME_SAMPLES && !queue.is_empty() {
                        let take = (FRAME_SAMPLES - self.pending.len()).min(queue.len());
                        for _ in 0..take {
                            if let Some(sample) = queue.pop_front() {
                                self.pending.push_back(sample * self.gain);
                            }
                        }
                    }
                    if self.pending.len() < FRAME_SAMPLES {
                        let wait = deadline.saturating_duration_since(Instant::now());
                        if wait.is_zero() {
                            return None;
                        }
                        let _ = self.input.ready.wait_timeout(queue, wait);
                    }
                }
            }
            if self.pending.len() >= FRAME_SAMPLES {
                let pcm: Vec<f32> = self.pending.drain(..FRAME_SAMPLES).collect();
                self.ts_us += 20_000;
                return Some(Frame::new(pcm, self.ts_us));
            }
            if Instant::now() >= deadline {
                return None;
            }
        }
    }

    fn overruns(&self) -> u64 {
        self.input.overruns()
    }
}
