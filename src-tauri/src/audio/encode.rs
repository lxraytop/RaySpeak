//! Opus 编码：48 kHz，帧长 10/20/40/60 ms，码率与音乐模式从配置来。

use audiopus::coder::Encoder as OpusEncoder;
use audiopus::{Application, Bitrate, Channels, SampleRate, Signal};

use super::config::AudioConfig;
use super::process::filters::limit;

const RATE: u32 = 48_000;

pub struct Encoder {
    encoder: OpusEncoder,
    channels: usize,
    codec: i32,
    frame_samples: usize,
    buffer: Vec<f32>,
}

impl Encoder {
    pub fn new(config: &AudioConfig) -> Result<Self, String> {
        let stereo = config.stereo();
        let channels = if stereo {
            Channels::Stereo
        } else {
            Channels::Mono
        };
        let application = if config.music_mode {
            Application::Audio
        } else {
            Application::Voip
        };
        let mut encoder = OpusEncoder::new(SampleRate::Hz48000, channels, application)
            .map_err(|error| format!("创建 Opus 编码器失败：{error}"))?;
        let _ = encoder.set_bitrate(Bitrate::BitsPerSecond((config.bitrate * 1000) as i32));
        // 音乐模式每帧的编码复杂度更高（还要 96 kb/s 以上），用 8 换回一点
        // 每帧预算：共享音频时引擎线程一旦超过 20 ms 就会掉帧（听感是咔嗒）。
        let _ = encoder.set_complexity(if config.music_mode { 8 } else { 10 });
        let _ = encoder.set_inband_fec(true);
        let _ = encoder.set_packet_loss_perc(5);
        let _ = encoder.set_dtx(false);
        let _ = encoder.set_signal(if config.music_mode {
            Signal::Music
        } else {
            Signal::Voice
        });
        Ok(Self {
            encoder,
            channels: if stereo { 2 } else { 1 },
            codec: config.codec(),
            frame_samples: (RATE as usize / 100) * (config.frame_size as usize / 10),
            buffer: Vec::with_capacity(RATE as usize / 10),
        })
    }

    pub fn codec(&self) -> i32 {
        self.codec
    }

    pub fn feed(&mut self, pcm: &[f32]) -> Vec<Vec<u8>> {
        self.buffer.extend_from_slice(pcm);
        let mut packets = Vec::new();
        while self.buffer.len() >= self.frame_samples {
            let chunk: Vec<f32> = self.buffer.drain(..self.frame_samples).collect();
            if let Some(packet) = self.encode(&chunk) {
                packets.push(packet);
            }
        }
        packets
    }

    /// 关闸时把残留样本补零发掉，避免下一句以半帧开头。
    pub fn flush(&mut self) -> Vec<Vec<u8>> {
        if self.buffer.is_empty() {
            return Vec::new();
        }
        let mut chunk = std::mem::take(&mut self.buffer);
        chunk.resize(self.frame_samples, 0.0);
        self.encode(&chunk).into_iter().collect()
    }

    fn encode(&mut self, pcm: &[f32]) -> Option<Vec<u8>> {
        let mut mono = pcm.to_vec();
        limit(&mut mono);
        let mut output = vec![0u8; 4000];
        let result = if self.channels == 2 {
            let mut stereo = Vec::with_capacity(mono.len() * 2);
            for sample in &mono {
                stereo.push(*sample);
                stereo.push(*sample);
            }
            self.encoder.encode_float(&stereo, &mut output)
        } else {
            self.encoder.encode_float(&mono, &mut output)
        };
        let size = result.ok()?;
        if size == 0 {
            return None;
        }
        output.truncate(size);
        Some(output)
    }
}
