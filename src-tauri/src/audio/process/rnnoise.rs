//! RNNoise（Xiph，`nnnoiseless` 纯 Rust 移植）本地降噪。
//!
//! 48 kHz 原生、480 点一帧；960 点帧拆成两个 480 点块处理后再拼回，
//! 因此不改变采集→门控→编码的 20 ms 节奏。音乐模式由调用方跳过本处理器。

use nnnoiseless::DenoiseState;

use super::{DenoiseParams, Processor};
use crate::audio::capture::Frame;

const BLOCK: usize = 480;
const SCALE: f32 = 32768.0;

pub struct RnNoiseProcessor {
    state: Box<DenoiseState<'static>>,
    pending: Vec<f32>,
    mix: f32,
}

impl RnNoiseProcessor {
    pub fn new() -> Self {
        Self {
            state: DenoiseState::new(),
            pending: Vec::with_capacity(BLOCK * 4),
            mix: 1.0,
        }
    }
}

impl Processor for RnNoiseProcessor {
    fn process(&mut self, frame: &mut Frame) {
        let dry = (self.mix < 0.999).then(|| frame.pcm.clone());
        self.pending.extend_from_slice(&frame.pcm);
        let blocks = self.pending.len() / BLOCK;
        if blocks == 0 {
            return;
        }
        let mut output = Vec::with_capacity(blocks * BLOCK);
        let mut input_block = [0.0f32; BLOCK];
        let mut output_block = [0.0f32; BLOCK];
        for index in 0..blocks {
            let start = index * BLOCK;
            for (sample, target) in self.pending[start..start + BLOCK]
                .iter()
                .zip(input_block.iter_mut())
            {
                *target = *sample * SCALE;
            }
            self.state.process_frame(&mut output_block, &input_block);
            output.extend(output_block.iter().map(|value| value / SCALE));
        }
        self.pending.drain(..blocks * BLOCK);
        // 输入始终是 20 ms（960 点），输出也应是同样长度；不足时补静音，
        // 避免下游门控把它当成半帧。
        if output.len() < frame.pcm.len() {
            output.resize(frame.pcm.len(), 0.0);
        }
        output.truncate(frame.pcm.len());
        if let Some(dry) = dry {
            let wet = self.mix;
            for (out, input) in output.iter_mut().zip(dry.iter()) {
                *out = *out * wet + *input * (1.0 - wet);
            }
        }
        frame.pcm = output;
    }

    fn set_params(&mut self, params: DenoiseParams) {
        self.mix = params.mix.clamp(0.0, 1.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(pcm: Vec<f32>) -> Frame {
        Frame::new(pcm, 0)
    }

    fn rms(samples: &[f32]) -> f32 {
        let power = samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32;
        power.sqrt()
    }

    #[test]
    fn keeps_frame_length_and_finiteness() {
        let mut processor = RnNoiseProcessor::new();
        for index in 0..10 {
            let sample = (index as f32 * 0.7).sin() * 0.2;
            let mut input = frame(vec![sample; 960]);
            processor.process(&mut input);
            assert_eq!(input.pcm.len(), 960);
            assert!(input.pcm.iter().all(|value| value.is_finite()));
        }
    }

    #[test]
    fn silence_stays_silent() {
        let mut processor = RnNoiseProcessor::new();
        let mut last = Vec::new();
        for _ in 0..6 {
            let mut input = frame(vec![0.0; 960]);
            processor.process(&mut input);
            last = input.pcm;
        }
        assert!(rms(&last) < 1e-4);
    }

    #[test]
    fn zero_mix_passes_the_dry_signal() {
        let mut processor = RnNoiseProcessor::new();
        processor.set_params(DenoiseParams {
            mix: 0.0,
            ..DenoiseParams::default()
        });
        let pcm: Vec<f32> = (0..960).map(|i| (i as f32 * 0.05).sin() * 0.3).collect();
        let mut input = frame(pcm.clone());
        processor.process(&mut input);
        assert_eq!(input.pcm, pcm);
    }

    #[test]
    fn stationary_noise_is_attenuated() {
        let mut processor = RnNoiseProcessor::new();
        let mut seed = 0x1234_5678u32;
        let mut input_rms = 0.0;
        let mut output_rms = 0.0;
        for index in 0..300 {
            let mut pcm = Vec::with_capacity(960);
            for _ in 0..960 {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let noise = ((seed >> 8) as f32 / 8_388_608.0) - 1.0;
                pcm.push(noise * 0.1);
            }
            let input = rms(&pcm);
            let mut frame = frame(pcm);
            processor.process(&mut frame);
            // 模型有预热窗口，只统计最后 10 帧；白噪声最不容易被压，
            // 实测约 -6 dB，留足余量断言至少 -3 dB。
            if index >= 290 {
                input_rms += input;
                output_rms += rms(&frame.pcm);
            }
        }
        assert!(output_rms < input_rms * 0.71, "{output_rms} vs {input_rms}");
    }
}
