//! 发送门控：VAD / PTT / 常开 + 保持时长 + 开闸前预录。
//!
//! 与协议无关，只决定「这一帧发不发」。门控前的电平用于 VAD 判定，
//! 门控后的帧才会进入编码器。

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use crate::audio::capture::Frame;

const FADE_SAMPLES: usize = 480;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GateMode {
    Vad,
    PushToTalk,
    Open,
}

impl GateMode {
    pub fn from_str(value: &str) -> Self {
        match value {
            "ptt" => GateMode::PushToTalk,
            "open" => GateMode::Open,
            _ => GateMode::Vad,
        }
    }
}

#[derive(Debug, Clone)]
pub struct GateConfig {
    pub mode: GateMode,
    pub threshold_db: f32,
    pub hold_ms: u32,
    /// 开闸前补发的帧数（20 ms/帧）
    pub preroll_frames: usize,
}

impl Default for GateConfig {
    fn default() -> Self {
        Self {
            mode: GateMode::Vad,
            threshold_db: -45.0,
            hold_ms: 300,
            preroll_frames: 6,
        }
    }
}

pub struct VoiceGate {
    config: GateConfig,
    ptt: bool,
    muted: bool,
    /// 强制开闸：应用音频共享期间必须持续发送，不能被 VAD / PTT 判定关掉。
    force: bool,
    open: bool,
    hold_until: Option<Instant>,
    preroll: VecDeque<Vec<f32>>,
    level_db: f32,
}

impl VoiceGate {
    pub fn new(config: GateConfig) -> Self {
        Self {
            config,
            ptt: false,
            muted: false,
            force: false,
            open: false,
            hold_until: None,
            preroll: VecDeque::new(),
            level_db: -90.0,
        }
    }

    pub fn configure(&mut self, config: GateConfig) {
        self.config = config;
        while self.preroll.len() > self.config.preroll_frames {
            self.preroll.pop_front();
        }
        if self.config.preroll_frames == 0 {
            self.preroll.clear();
        }
    }

    pub fn set_ptt(&mut self, active: bool) {
        self.ptt = active;
    }

    /// 按键说话当前是否按下；共享应用音频时用来决定麦克风是否并入。
    pub fn ptt_active(&self) -> bool {
        self.ptt
    }

    /// 应用音频共享时打开：无视输入方式与 VAD，连续发送。
    /// 只在「由开到关」的瞬间清掉 hold——引擎每 20 ms 都会调一次，
    /// 无条件清 hold 会把 VAD 的尾音保持弄坏。
    pub fn set_force(&mut self, active: bool) {
        if self.force && !active {
            self.hold_until = None;
        }
        self.force = active;
    }

    pub fn set_muted(&mut self, muted: bool) {
        if muted {
            self.hold_until = None;
        }
        self.muted = muted;
    }

    pub fn is_open(&self) -> bool {
        self.open
    }

    pub fn level_db(&self) -> f32 {
        self.level_db
    }

    pub fn reset(&mut self) {
        self.open = false;
        self.hold_until = None;
        self.preroll.clear();
        self.level_db = -90.0;
    }

    /// 返回 (是否开闸, 处理后的帧)。关闸时帧被丢弃（进入 preroll 或直接丢掉），
    /// 开闸瞬间把预录帧拼进当前帧一起发出，避免吞掉第一个字。
    pub fn apply(&mut self, mut frame: Frame, now: Instant) -> (bool, Option<Frame>) {
        let energy: f64 = frame
            .pcm
            .iter()
            .map(|value| (*value as f64) * (*value as f64))
            .sum();
        let rms = (energy / frame.pcm.len().max(1) as f64).sqrt() as f32;
        self.level_db = 20.0 * rms.max(1e-5).log10();

        let wants = !self.muted
            && (self.force
                || match self.config.mode {
                    GateMode::PushToTalk => self.ptt,
                    GateMode::Open => true,
                    GateMode::Vad => self.level_db >= self.config.threshold_db,
                });
        if wants && self.config.mode == GateMode::Vad {
            self.hold_until =
                Some(now + Duration::from_millis(self.config.hold_ms as u64));
        }
        let holding = self.config.mode != GateMode::PushToTalk
            && self
                .hold_until
                .map(|until| now < until)
                .unwrap_or(false);
        let open = wants || holding;

        if open {
            if !self.open {
                let mut merged: Vec<f32> = Vec::with_capacity(
                    frame.pcm.len() + self.preroll.len() * frame.pcm.len(),
                );
                for buffered in self.preroll.drain(..) {
                    merged.extend_from_slice(&buffered);
                }
                merged.extend_from_slice(&frame.pcm);
                let ramp = FADE_SAMPLES.min(merged.len());
                for (index, sample) in merged.iter_mut().take(ramp).enumerate() {
                    // 1..=ramp 而不是 0/ramp：首样本不为 0，听感更自然。
                    *sample *= (index + 1) as f32 / (ramp + 1) as f32;
                }
                frame.pcm = merged;
                self.preroll.clear();
            }
            self.open = true;
            return (true, Some(frame));
        }

        if self.open {
            // 关闸帧做淡出，避免尾部硬切成爆音。
            let len = frame.pcm.len();
            let ramp = FADE_SAMPLES.min(len);
            for (index, sample) in frame.pcm.iter_mut().skip(len - ramp).enumerate() {
                *sample *= (ramp - index) as f32 / (ramp + 1) as f32;
            }
            self.open = false;
            self.hold_until = None;
            self.preroll.clear();
            return (false, Some(frame));
        }

        if self.config.preroll_frames > 0 {
            let keep = frame
                .pcm
                .len()
                .min(crate::audio::capture::FRAME_SAMPLES);
            let start = frame.pcm.len() - keep;
            self.preroll.push_back(frame.pcm[start..].to_vec());
            while self.preroll.len() > self.config.preroll_frames {
                self.preroll.pop_front();
            }
        }
        (false, None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(amplitude: f32) -> Frame {
        Frame::new(vec![amplitude; crate::audio::capture::FRAME_SAMPLES], 0)
    }

    // VAD：安静帧不开闸；说话帧开闸并在 hold 内保持；超时后关闸。
    #[test]
    fn vad_opens_holds_and_closes() {
        let mut gate = VoiceGate::new(GateConfig {
            mode: GateMode::Vad,
            threshold_db: -45.0,
            hold_ms: 200,
            preroll_frames: 2,
        });
        let start = Instant::now();
        let (open, out) = gate.apply(frame(0.0005), start);
        assert!(!open);
        assert!(out.is_none());

        let (open, out) = gate.apply(frame(0.3), start + Duration::from_millis(20));
        assert!(open);
        // 预录帧会被拼进开闸帧，长度大于单帧。
        assert!(out.map(|frame| frame.pcm.len()).unwrap_or(0) > 960);

        let (open, _) = gate.apply(frame(0.0005), start + Duration::from_millis(120));
        assert!(open, "hold 内应保持开闸");

        let (open, _) = gate.apply(frame(0.0005), start + Duration::from_millis(400));
        assert!(!open, "超过 hold 后应关闸");
    }

    // PTT：只有按下时才发；默认预录不参与 PTT 判定。
    #[test]
    fn push_to_talk_follows_key_state() {
        let mut gate = VoiceGate::new(GateConfig {
            mode: GateMode::PushToTalk,
            threshold_db: -45.0,
            hold_ms: 300,
            preroll_frames: 0,
        });
        let now = Instant::now();
        let (open, _) = gate.apply(frame(0.4), now);
        assert!(!open);
        gate.set_ptt(true);
        let (open, out) = gate.apply(frame(0.4), now + Duration::from_millis(20));
        assert!(open);
        assert!(out.is_some());
        gate.set_ptt(false);
        let (open, out) = gate.apply(frame(0.4), now + Duration::from_millis(40));
        assert!(!open);
        // 关闸帧带淡出，仍需发送尾部。
        assert!(out.is_some());
    }

    // 静音时无论模式如何都不开闸。
    #[test]
    fn muted_gate_never_opens() {
        let mut gate = VoiceGate::new(GateConfig {
            mode: GateMode::Open,
            threshold_db: -45.0,
            hold_ms: 300,
            preroll_frames: 0,
        });
        gate.set_muted(true);
        let (open, out) = gate.apply(frame(0.5), Instant::now());
        assert!(!open);
        assert!(out.is_none());
    }

    // 应用音频共享：强制开闸无视输入方式，取消后立刻回到原判定。
    #[test]
    fn force_opens_gate_regardless_of_mode() {
        let mut gate = VoiceGate::new(GateConfig {
            mode: GateMode::PushToTalk,
            threshold_db: -45.0,
            hold_ms: 300,
            preroll_frames: 0,
        });
        let now = Instant::now();
        gate.set_force(true);
        let (open, out) = gate.apply(frame(0.0), now);
        assert!(open, "共享期间静音帧也要持续发送");
        assert!(out.is_some());

        gate.set_force(false);
        let (open, _) = gate.apply(frame(0.0), now + Duration::from_millis(40));
        assert!(!open, "停止共享后 PTT 没按就不该继续发");
    }

    // 引擎每 20 ms 都会调一次 set_force(false)，不能把 VAD 的尾音保持清掉。
    #[test]
    fn repeated_force_off_keeps_vad_hold() {
        let mut gate = VoiceGate::new(GateConfig {
            mode: GateMode::Vad,
            threshold_db: -45.0,
            hold_ms: 200,
            preroll_frames: 0,
        });
        let start = Instant::now();
        let (open, _) = gate.apply(frame(0.3), start);
        assert!(open);
        for step in 1..4 {
            gate.set_force(false);
            let (open, _) = gate.apply(frame(0.0005), start + Duration::from_millis(20 * step));
            assert!(open, "hold 期内无论调用多少次 set_force(false) 都应保持开闸");
        }
    }
}
