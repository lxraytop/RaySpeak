//! 采集 10 秒屏幕，编码成 H.264 Annex-B 文件（可用 ffmpeg / PotPlayer 播放）。
//!
//! ```text
//! cargo run --release --example encode_to_file -- out.h264
//! ```
//!
//! 想看真实负载下的帧率，先在屏幕上放一段全屏动画或视频——
//! **DXGI 是变化驱动的，桌面静止时它本来就不出帧**，此时测出来的帧率没有参考价值。

use std::io::Write;
use std::time::{Duration, Instant};

use raycapture::{CaptureConfig, ScreenEncoder};

const SECONDS: u64 = 10;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let path = std::env::args().nth(1).unwrap_or_else(|| "capture.h264".into());
    // 第二个参数可选：`1280x720` 之类的编码尺寸，用来验证 NVENC 内部缩放。
    let encode_size = std::env::args().nth(2).and_then(|raw| {
        let (w, h) = raw.split_once('x')?;
        Some((w.parse::<u32>().ok()?, h.parse::<u32>().ok()?))
    });

    let config = CaptureConfig {
        encode_size,
        ..CaptureConfig::default()
    };
    let mut encoder = ScreenEncoder::new(config.clone())?;
    println!(
        "采集 {}x{} → 编码 {}x{}，{}，目标 {}fps / {:.1} Mbps",
        encoder.width(),
        encoder.height(),
        encoder.encode_width(),
        encoder.encode_height(),
        encoder.path().describe(),
        config.fps,
        config.bitrate as f64 / 1e6
    );

    let mut file = std::io::BufWriter::new(std::fs::File::create(&path)?);
    let mut buf = Vec::with_capacity(512 * 1024);
    let frame_interval = Duration::from_micros(1_000_000 / config.fps as u64);
    let start = Instant::now();
    let mut next = start;
    let mut frames = 0u64;
    let mut keyframes = 0u64;
    let mut bytes = 0u64;
    let mut encode_ms = 0f64;
    let mut transfer_ms = 0f64;
    let mut timeouts = 0u64;

    while start.elapsed() < Duration::from_secs(SECONDS) {
        // 超时设成接近一帧预算：桌面静止时不会空转，桌面一动就立刻返回。
        match encoder.next_frame(16, &mut buf)? {
            Some(frame) => {
                file.write_all(&buf)?;
                frames += 1;
                bytes += buf.len() as u64;
                encode_ms += frame.encode_ms;
                transfer_ms += frame.transfer_ms;
                if frame.is_keyframe {
                    keyframes += 1;
                }
                buf.clear();

                // DXGI 按显示器刷新率交付（165Hz 屏会给 165fps），必须自己节流。
                next += frame_interval;
                let now = Instant::now();
                if next > now {
                    std::thread::sleep(next - now);
                } else {
                    next = now;
                }
            }
            None => timeouts += 1,
        }
    }

    file.flush()?;
    let elapsed = start.elapsed().as_secs_f64();
    println!("\n=== 结果 ===");
    println!("输出文件：{path}");
    println!(
        "{frames} 帧（关键帧 {keyframes}），{elapsed:.2}s → {:.1} fps",
        frames as f64 / elapsed
    );
    println!(
        "单帧：编码 {:.2} ms，中转 {:.2} ms",
        encode_ms / frames.max(1) as f64,
        transfer_ms / frames.max(1) as f64
    );
    println!(
        "码率 {:.2} Mbps；超时 {} 次（桌面无变化的次数）",
        bytes as f64 * 8.0 / elapsed / 1e6,
        timeouts
    );
    if let Some(sps) = encoder.sps() {
        println!(
            "SPS：{}x{}，{} @ Level {}，profile-level-id={}",
            sps.width,
            sps.height,
            sps.profile_name(),
            sps.level_name(),
            sps.profile_level_id()
        );
    }
    if frames == 0 {
        println!("\n⚠ 一帧都没抓到。屏幕是不是完全静止？放一段全屏动画再试。");
    }
    Ok(())
}
