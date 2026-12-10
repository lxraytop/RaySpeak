#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // 火山采集可用性：SDK/DLL/AppId 三件事分别排查。
    if std::env::args().any(|arg| arg == "--audio-status") {
        println!("{}", rayspeak_lib::audio_status_report());
        return;
    }
    // 现场排障入口：逐个探测输入设备是否有信号。
    if std::env::args().any(|arg| arg == "--mic-scan") {
        let report = rayspeak_lib::mic_scan();
        let _ = std::fs::write("mic-scan.json", &report);
        println!("{report}");
        return;
    }
    // 麦克风诊断：录 8 秒（可传秒数），输出 WAV + 客观指标。
    if let Some(index) = std::env::args().position(|arg| arg == "--mic-diag") {
        let seconds = std::env::args()
            .nth(index + 1)
            .and_then(|value| value.parse::<f32>().ok())
            .unwrap_or(8.0);
        let report = rayspeak_lib::mic_diag(seconds);
        let _ = std::fs::write("mic-diag.json", &report);
        println!("{report}");
        return;
    }
    // 排查 ansMode 是否真的作用在采集回调上：同一设备依次录 0/3/4 档。
    if let Some(index) = std::env::args().position(|arg| arg == "--ans-probe") {
        let seconds = std::env::args()
            .nth(index + 1)
            .and_then(|value| value.parse::<f32>().ok())
            .unwrap_or(2.5);
        println!("{}", rayspeak_lib::ans_probe(seconds));
        return;
    }
    rayspeak_lib::run()
}
