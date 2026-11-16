use super::Processor;
use crate::audio::capture::Frame;

/// 80 Hz 一阶高通：去掉直流、桌面震动与空调低频隆隆声。
pub struct HighPass {
    x: f32,
    y: f32,
}

const ALPHA: f32 = 0.9899;

impl HighPass {
    pub fn new() -> Self {
        Self { x: 0.0, y: 0.0 }
    }
}

impl Processor for HighPass {
    fn process(&mut self, frame: &mut Frame) {
        for sample in frame.pcm.iter_mut() {
            let input = *sample;
            let output = ALPHA * (self.y + input - self.x);
            self.x = input;
            self.y = output;
            *sample = output;
        }
    }

    fn name(&self) -> &'static str {
        "highpass"
    }
}

/// 软噪声门：低于阈值时整帧压到 -depth dB，开得快、关得慢。
/// 只用于 WebView 回退链路；火山链路由 AINS 承担降噪。
pub struct NoiseGate {
    threshold_db: f32,
    depth_db: f32,
    gain: f32,
}

impl NoiseGate {
    pub fn new(threshold_db: f32, depth_db: f32) -> Self {
        Self {
            threshold_db,
            depth_db: depth_db.abs(),
            gain: 1.0,
        }
    }
}

impl Processor for NoiseGate {
    fn process(&mut self, frame: &mut Frame) {
        if frame.pcm.is_empty() {
            return;
        }
        let energy: f64 = frame
            .pcm
            .iter()
            .map(|value| (*value as f64) * (*value as f64))
            .sum();
        let rms = (energy / frame.pcm.len() as f64).sqrt() as f32;
        let level_db = 20.0 * rms.max(1e-6).log10();
        let target = if level_db >= self.threshold_db {
            1.0
        } else {
            10f32.powf(-self.depth_db / 20.0)
        };
        let coefficient = if target > self.gain { 0.7 } else { 0.15 };
        let start = self.gain;
        self.gain += (target - self.gain) * coefficient;
        let step = (self.gain - start) / frame.pcm.len() as f32;
        let mut gain = start;
        for sample in frame.pcm.iter_mut() {
            gain += step;
            *sample *= gain;
        }
    }

    fn name(&self) -> &'static str {
        "noise-gate"
    }
}

/// 软限幅：0.7 以上用 tanh 压到 1.0，避免硬削产生方波谐波。
pub fn limit(pcm: &mut [f32]) {
    for sample in pcm.iter_mut() {
        let magnitude = sample.abs();
        if magnitude > 0.7 {
            *sample = sample.signum() * (0.7 + 0.3 * ((magnitude - 0.7) / 0.3).tanh());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::capture::FRAME_SAMPLES;

    #[test]
    fn high_pass_removes_dc_offset() {
        let mut processor = HighPass::new();
        let mut frame = Frame::new(vec![0.5f32; FRAME_SAMPLES], 0);
        for _ in 0..10 {
            frame.pcm.fill(0.5);
            processor.process(&mut frame);
        }
        let peak = frame.pcm.iter().fold(0.0f32, |acc, v| acc.max(v.abs()));
        assert!(peak < 0.01, "DC offset must be blocked, got peak {peak}");
    }

    #[test]
    fn noise_gate_attenuates_noise_and_opens_on_voice() {
        let mut gate = NoiseGate::new(-45.0, 18.0);
        let mut frame = Frame::new(vec![0.0012f32; FRAME_SAMPLES], 0);
        for _ in 0..40 {
            frame.pcm.fill(0.0012);
            gate.process(&mut frame);
        }
        let peak = frame.pcm.iter().fold(0.0f32, |acc, v| acc.max(v.abs()));
        assert!(peak < 0.0006, "gated noise should drop ~18 dB, got {peak}");

        for _ in 0..40 {
            frame.pcm.fill(0.2);
            gate.process(&mut frame);
        }
        assert!(frame.pcm[FRAME_SAMPLES - 1] > 0.18, "gate must reopen on speech");
    }

    #[test]
    fn limiter_keeps_signal_bounded() {
        let mut frame: Vec<f32> = (0..FRAME_SAMPLES)
            .map(|index| (index as f32 * 0.11).sin() * 1.8)
            .collect();
        limit(&mut frame);
        assert!(frame.iter().all(|value| value.abs() <= 1.0));
        assert!(frame.iter().any(|value| value.abs() > 0.85));
    }
}
