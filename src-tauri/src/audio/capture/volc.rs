//! veRTC 内部采集：设备、3A 与 AI 降噪全部由 SDK 负责，回调直接给出处理后的 PCM。

use std::cell::UnsafeCell;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use ringbuf::traits::{Consumer, Producer, Split};
use ringbuf::{HeapCons, HeapProd, HeapRb};

use crate::audio_volc::Engine;
use crate::audio::capture::{Capture, DeviceInfo, Frame, FRAME_SAMPLES};

struct VolcSink {
    producer: UnsafeCell<HeapProd<f32>>,
    overruns: AtomicU64,
}

// SDK 的 onRecordAudioFrame 固定由同一条采集线程回调；Rust 侧只在 poll 中读消费者。
unsafe impl Sync for VolcSink {}
unsafe impl Send for VolcSink {}

impl VolcSink {
    fn push(&self, samples: &[f32]) {
        // 回调线程内不加锁、不分配：写满就丢这一帧并计数。
        let producer = unsafe { &mut *self.producer.get() };
        if producer.push_slice(samples) < samples.len() {
            self.overruns.fetch_add(1, Ordering::Relaxed);
        }
    }
}

extern "C" fn on_frame(
    samples: *const f32,
    count: i32,
    _rate: i32,
    _channels: i32,
    _ts_us: i64,
    user: *mut std::os::raw::c_void,
) {
    if samples.is_null() || user.is_null() || count <= 0 {
        return;
    }
    let sink = unsafe { &*(user as *const VolcSink) };
    let slice = unsafe { std::slice::from_raw_parts(samples, count as usize) };
    sink.push(slice);
}

pub struct VolcCapture {
    engine: Option<Engine>,
    sink: *mut VolcSink,
    consumer: HeapCons<f32>,
    pending: VecDeque<f32>,
    overruns: u64,
    gain: f32,
    device: Option<String>,
    ans_mode: i32,
    running: bool,
    ts_us: i64,
    resource_dir: Option<PathBuf>,
    error: Option<String>,
}

impl VolcCapture {
    pub fn new(resource_dir: Option<&Path>) -> Self {        let ring = HeapRb::<f32>::new(RATE_SECONDS * super::RATE as usize);
        let (producer, consumer) = ring.split();
        let sink = Box::into_raw(Box::new(VolcSink {
            producer: UnsafeCell::new(producer),
            overruns: AtomicU64::new(0),
        }));
        Self {
            engine: None,
            sink,
            consumer,
            pending: VecDeque::with_capacity(FRAME_SAMPLES * 4),
            overruns: 0,
            gain: 1.0,
            device: None,
            // 只做采集：veRTC 的降噪依赖进房链路，实测不作用在回调帧上，
            // 降噪改由本地处理链（RNNoise）完成。
            ans_mode: 0,
            running: false,
            ts_us: 0,
            resource_dir: resource_dir.map(Path::to_path_buf),
            error: None,
        }
    }

    fn ensure_engine(&mut self) -> Result<(), String> {
        if self.engine.is_some() {
            return Ok(());
        }
        let mut engine = Engine::new(self.resource_dir.as_deref())?;
        engine.set_gain((self.gain * 100.0).round().clamp(0.0, 400.0) as i32);
        if let Some(device) = self.device.clone() {
            engine.select_device(&device)?;
        }
        self.engine = Some(engine);
        Ok(())
    }

    fn fill_pending(&mut self) {
        while self.pending.len() < FRAME_SAMPLES {
            let mut chunk = [0.0f32; 1024];
            let read = self.consumer.pop_slice(&mut chunk);
            if read == 0 {
                break;
            }
            self.pending.extend(chunk[..read].iter().copied());
        }
        // 端到端卡顿后不要无限追帧：保留最近 2 秒。
        let limit = super::RATE as usize * 2;
        if self.pending.len() > limit {
            let drop = self.pending.len() - limit;
            self.pending.drain(..drop);
            self.overruns = self.overruns.saturating_add(1);
        }
    }
}

const RATE_SECONDS: usize = 2;

// 裸指针由 C++ 侧持有；句柄与 sink 只在采集线程内创建/销毁。
unsafe impl Send for VolcCapture {}

impl Capture for VolcCapture {
    fn start(&mut self) -> Result<(), String> {
        self.ensure_engine()?;
        let sink = self.sink as *mut std::os::raw::c_void;
        let engine = self.engine.as_mut().ok_or("采集引擎未初始化")?;
        engine.set_callback(on_frame, sink);
        match engine.start(self.ans_mode) {
            Ok(()) => {
                self.running = true;
                self.error = None;
                self.pending.clear();
                Ok(())
            }
            Err(error) => {
                self.error = Some(error.clone());
                Err(error)
            }
        }
    }

    fn stop(&mut self) {
        if let Some(engine) = self.engine.as_mut() {
            engine.stop();
        }
        // 释放引擎：下次开始时重新创建，避免设备被独占后状态卡死。
        self.engine = None;
        self.running = false;
        self.pending.clear();
    }

    fn devices(&mut self) -> Result<Vec<DeviceInfo>, String> {
        self.ensure_engine()?;
        let engine = self.engine.as_mut().ok_or("采集引擎未初始化")?;
        Ok(engine
            .devices()
            .into_iter()
            .map(|(id, name, is_default)| DeviceInfo {
                id,
                name,
                is_default,
            })
            .collect())
    }

    fn select_device(&mut self, id: &str) -> Result<(), String> {
        let id = id.trim();
        self.device = if id.is_empty() {
            None
        } else {
            Some(id.to_string())
        };
        if let Some(engine) = self.engine.as_mut() {
            engine.select_device(id)?;
        }
        Ok(())
    }

    fn set_gain(&mut self, gain: f32) {
        self.gain = gain.clamp(0.0, 2.0);
        if let Some(engine) = self.engine.as_mut() {
            engine.set_gain((self.gain * 100.0).round() as i32);
        }
    }

    fn poll(&mut self, timeout: Duration) -> Option<Frame> {        if !self.running {
            return None;
        }
        let deadline = Instant::now() + timeout;
        loop {
            self.fill_pending();
            if self.pending.len() >= FRAME_SAMPLES {
                let pcm: Vec<f32> = self.pending.drain(..FRAME_SAMPLES).collect();
                self.ts_us += 20_000;
                return Some(Frame::new(pcm, self.ts_us));
            }
            if Instant::now() >= deadline {
                return None;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
    }
}

impl Drop for VolcCapture {
    fn drop(&mut self) {
        // 先销毁引擎，确保回调线程已经停下，再回收 ringbuf 生产者。
        self.engine = None;
        if !self.sink.is_null() {
            unsafe {
                drop(Box::from_raw(self.sink));
            }
            self.sink = std::ptr::null_mut();
        }
    }
}

impl VolcCapture {
    pub fn set_ans(&mut self, mode: i32) -> Result<(), String> {
        self.ans_mode = mode.clamp(0, 4);
        match self.engine.as_mut() {
            Some(engine) => engine.set_ans(self.ans_mode),
            None => Ok(()),
        }
    }

    pub fn overruns(&self) -> u64 {
        let ring = unsafe {
            if self.sink.is_null() {
                0
            } else {
                (*self.sink).overruns.load(Ordering::Relaxed)
            }
        };
        self.overruns.saturating_add(ring)
    }

    pub fn device(&self) -> Option<String> {
        self.device.clone()
    }

    pub fn is_running(&self) -> bool {
        self.running
    }
}

/// 未连接时的设备枚举：临时创建/销毁引擎，SDK 同一时刻只允许一个实例。
pub fn list_devices(resource_dir: Option<&Path>) -> Result<Vec<DeviceInfo>, String> {
    let mut engine = Engine::new(resource_dir)?;
    Ok(engine
        .devices()
        .into_iter()
        .map(|(id, name, is_default)| DeviceInfo {
            id,
            name,
            is_default,
        })
        .collect())
}
