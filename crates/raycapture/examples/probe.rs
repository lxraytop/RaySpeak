//! 拓扑探针：列出所有 GPU 与显示器，判断这台机器能不能用 raycapture。
//!
//! ```text
//! cargo run --release --example probe
//! ```

use raycapture::gpu;

fn main() {
    println!("=== GPU 适配器 ===");
    match gpu::list_adapters() {
        Ok(list) => {
            for a in &list {
                println!(
                    "  [{:>2}] {:<40} vendor=0x{:04x} device=0x{:04x} 显存={:.1} GB{}",
                    a.index,
                    a.name,
                    a.vendor_id,
                    a.device_id,
                    a.dedicated_memory as f64 / 1024.0 / 1024.0 / 1024.0,
                    if a.is_nvidia() { "  ← NVENC 在这张卡上" } else { "" }
                );
            }
            if !list.iter().any(|a| a.is_nvidia()) {
                println!("  ⚠ 没有 NVIDIA 适配器，NVENC 硬编不可用");
            }
        }
        Err(e) => println!("  枚举失败：{e}"),
    }

    println!("\n=== 显示器输出 ===");
    match gpu::list_outputs() {
        Ok(list) => {
            for o in &list {
                println!(
                    "  [{:>2}] {:<20} 适配器={} {}x{}{}",
                    o.index,
                    o.name,
                    o.adapter_index,
                    o.width,
                    o.height,
                    if o.attached_to_desktop { "  ← 桌面" } else { "  （未连接桌面）" }
                );
            }
            if !list.iter().any(|o| o.attached_to_desktop) {
                println!("  ⚠ 没有已连接桌面的输出");
            }
        }
        Err(e) => println!("  枚举失败：{e}"),
    }

    println!("\n=== 采集拓扑 ===");
    match gpu::Topology::detect(None) {
        Ok(t) => println!(
            "  输出 #{}，采集与编码{}同一张 GPU → {}",
            t.output_index,
            if t.same_adapter { "是" } else { "不是" },
            if t.same_adapter {
                "可以走零拷贝"
            } else {
                "需要 CPU 中转（跨适配器共享纹理不可用）"
            }
        ),
        Err(e) => println!("  探测失败：{e}"),
    }

    println!("\n=== 编码器 ===");
    match raycapture::ScreenEncoder::new(raycapture::CaptureConfig::default()) {
        Ok(encoder) => {
            println!("  采集 {}x{}", encoder.width(), encoder.height());
            println!("  路径：{}", encoder.path().describe());
            println!("  驱动 NVENC API：{}", encoder.driver_version());
            match encoder.capabilities() {
                Ok(caps) => {
                    println!("  最大分辨率：{}x{}", caps.max_width, caps.max_height);
                    println!("  MB/s 上限：{}", caps.max_mb_per_sec);
                    let need = (encoder.width() / 16) * (encoder.height() / 16) * 60;
                    println!(
                        "  当前需求：{} MB/s（{}）",
                        need,
                        if need <= caps.max_mb_per_sec as u32 { "够用" } else { "超出上限" }
                    );
                    println!("  编码引擎数：{}，CABAC：{}", caps.encoder_engines, caps.supports_cabac);
                }
                Err(e) => println!("  能力查询失败：{e}"),
            }
        }
        Err(e) => println!("  初始化失败：{e}"),
    }
}
