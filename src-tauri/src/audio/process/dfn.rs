//! DeepFilterNet3（`deep-filter-rt`，tract 纯 Rust 推理）本地降噪。
//!
//! 48 kHz 原生、480 点（10 ms）一跳；20 ms 帧拆成两个块处理。
//! 模型输出相对输入延迟 30 ms（10 ms STFT 重叠 + 2 帧前瞻），
//! 换来比 RNNoise 更干净的稳态噪声抑制；音乐模式由调用方跳过本处理器。
//!
//! 模型随 crate 内嵌，不联网、不落盘；失败时直通（不改变帧）。

use deep_filter_rt::tract::{DfParams, DfTract, RuntimeParams};
use ndarray::Array2;

use super::{DenoiseParams, Processor};
use crate::audio::capture::Frame;

const BLOCK: usize = 480;
/// 与 deep-filter-rt 的 `RuntimeParams` 默认值一致。
const POST_FILTER_BETA: f32 = 0.02;

pub struct DfnProcessor {
    model: Option<DfTract>,
    pending: Vec<f32>,
    noisy: Array2<f32>,
    enhanced: Array2<f32>,
    mix: f32,
    atten_db: f32,
    post_filter: bool,
}

impl DfnProcessor {
    pub fn new() -> Self {
        // 内嵌模型解析失败几乎不可能发生；真失败时直通，至少不中断语音。
        let model = DfTract::new(DfParams::default(), &RuntimeParams::default()).ok();
        Self {
            model,
            pending: Vec::with_capacity(BLOCK * 2),
            noisy: Array2::zeros((1, BLOCK)),
            enhanced: Array2::zeros((1, BLOCK)),
            mix: 1.0,
            atten_db: 100.0,
            post_filter: true,
        }
    }
}

impl Processor for DfnProcessor {
    fn process(&mut self, frame: &mut Frame) {
        let Some(model) = self.model.as_mut() else {
            return;
        };
        self.pending.extend_from_slice(&frame.pcm);
        let blocks = self.pending.len() / BLOCK;
        if blocks == 0 {
            return;
        }
        let mut output = Vec::with_capacity(blocks * BLOCK);
        for index in 0..blocks {
            let start = index * BLOCK;
            let chunk = &self.pending[start..start + BLOCK];
            if let Some(noisy) = self.noisy.as_slice_mut() {
                noisy.copy_from_slice(chunk);
            }
            match model.process(self.noisy.view(), self.enhanced.view_mut()) {
                Ok(_) => {
                    if self.mix >= 0.999 {
                        output.extend(self.enhanced.iter().copied());
                    } else {
                        let wet = self.mix;
                        for (enhanced, dry) in self.enhanced.iter().zip(chunk) {
                            output.push(*enhanced * wet + *dry * (1.0 - wet));
                        }
                    }
                }
                Err(_) => output.extend_from_slice(chunk),
            }
        }
        self.pending.drain(..blocks * BLOCK);
        // 与 RNNoise 一致：输入 20 ms，输出保持同样长度，避免门控收到半帧。
        if output.len() < frame.pcm.len() {
            output.resize(frame.pcm.len(), 0.0);
        }
        output.truncate(frame.pcm.len());
        frame.pcm = output;
    }

    fn set_params(&mut self, params: DenoiseParams) {
        self.mix = params.mix.clamp(0.0, 1.0);
        self.atten_db = params.atten_db.clamp(0.0, 100.0);
        self.post_filter = params.post_filter;
        if let Some(model) = self.model.as_mut() {
            model.set_atten_lim(self.atten_db);
            model.set_pf_beta(if self.post_filter { POST_FILTER_BETA } else { 0.0 });
        }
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

    fn noise_frame(seed: &mut u32) -> Vec<f32> {
        (0..960)
            .map(|_| {
                *seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                (((*seed >> 8) as f32 / 8_388_608.0) - 1.0) * 0.1
            })
            .collect()
    }

    #[test]
    fn keeps_frame_length_and_finiteness() {
        let mut processor = DfnProcessor::new();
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
        let mut processor = DfnProcessor::new();
        let mut last = Vec::new();
        for _ in 0..20 {
            let mut input = frame(vec![0.0; 960]);
            processor.process(&mut input);
            last = input.pcm;
        }
        assert!(rms(&last) < 1e-4);
    }

    #[test]
    fn zero_mix_passes_the_dry_signal() {
        let mut processor = DfnProcessor::new();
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
        let mut processor = DfnProcessor::new();
        let mut seed = 0x1234_5678u32;
        let mut input_rms = 0.0;
        let mut output_rms = 0.0;
        // 前 50 帧留给模型预热与 30 ms 输出延迟，只统计后 20 帧。
        for index in 0..120 {
            let pcm = noise_frame(&mut seed);
            let input = rms(&pcm);
            let mut frame = frame(pcm);
            processor.process(&mut frame);
            if index >= 100 {
                input_rms += input;
                output_rms += rms(&frame.pcm);
            }
        }
        assert!(output_rms < input_rms * 0.14, "{output_rms} vs {input_rms}");
    }
}
