//! WASAPI 进程回环采集（`AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK`）。
//!
//! 两种目标：
//! - 全系统：激活虚拟回环设备并使用 **排除** 模式 + 本进程树，等于「除
//!   RaySpeak 之外的桌面声音」。排除本进程很关键——否则队友语音会被重新
//!   采进上行，形成回声。
//! - 单个应用：使用 **包含** 模式 + 目标 PID，只抓这个进程（及其子进程树）的声音。
//!
//! 采集线程：COM MTA + 事件驱动，把交织的立体声 f32 立即下混成单声道放进
//! 环形缓冲；音频引擎每 20 ms 取一帧混进麦克风帧。线程不 join（最多 200 ms
//! 内自己退出），避免阻塞上行链路。
//!
//! 兼容性：进程回环要求 Windows 10 2004（build 19041）及以上。更早的系统
//! 激活会失败，错误信息会明确指出这一限制。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use windows::core::{implement, Interface, Ref, PWSTR};
use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
use windows::Win32::Media::Audio::{
    eConsole, eRender, ActivateAudioInterfaceAsync, AudioSessionStateActive,
    AudioSessionStateExpired, IActivateAudioInterfaceAsyncOperation,
    IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl,
    IAudioCaptureClient, IAudioClient, IAudioSessionControl2, IAudioSessionManager2,
    IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_SHAREMODE_SHARED,
    AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
    AUDCLNT_STREAMFLAGS_LOOPBACK, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
    AUDIOCLIENT_ACTIVATION_PARAMS, AUDIOCLIENT_ACTIVATION_PARAMS_0,
    AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK, AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS,
    PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
    WAVEFORMATEX,
};
use windows::Win32::System::Com::StructuredStorage::{
    PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemAlloc, CoUninitialize, CLSCTX_ALL,
    COINIT_MULTITHREADED,
};
use windows::Win32::System::Threading::{
    CreateEventW, GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::System::Variant::VT_BLOB;

use super::AppTarget;

const SAMPLE_RATE: u32 = 48_000;
const CHANNELS: u16 = 2;
const BYTES_PER_SAMPLE: u16 = 4;
/// 2 秒环形缓冲：正常只用到目标值附近，容量是给停帧/卡顿留的余量。
const RING_SAMPLES: usize = SAMPLE_RATE as usize * 2;
/// 目标缓冲 80 ms。麦克风（veRTC 的重采样时钟）与播放设备是两套时钟，
/// 缓冲垫必须有；但也不必太厚——厚了只是加延迟。
const TARGET_SAMPLES: usize = 3_840;
/// 死区 ±10 ms：这个范围内不做任何修正，避免控制器来回抖。
const DRIFT_BAND: usize = 480;
/// 超出 300 ms 认为是引擎被卡过，直接对齐（一次性，不常发生）。
const HARD_MAX: usize = 14_400;
/// 最大变速 ±0.3%（约 5 音分，听不出来），再大就会被人耳察觉音高变化。
const MAX_RATIO_DELTA: f32 = 0.003;

/// 一次采集会话。`start` 返回时设备已激活并开始产样本。
pub struct AppCapture {
    /// 目标进程；None = 全系统（排除自身）
    pid: Option<u32>,
    stop: Arc<AtomicBool>,
    samples: Arc<Mutex<VecDeque<f32>>>,
    thread: Option<std::thread::JoinHandle<()>>,
    drift: Drift,
    underruns: u64,
}

/// 采样率转换状态：用线性插值把「设备时钟」重采样到「麦克风时钟」。
///
/// 早先的实现是「多出来的样本硬丢 1 个」——那是每帧一次波形台阶，
/// 听感就是持续的电流/咔嗒声。改成变速读取后，相位连续，没有任何台阶。
struct Drift {
    /// 每次输出推进多少输入样本；1.0 = 原速
    ratio: f32,
    /// 当前插值相位 0.0..1.0
    phase: f32,
    /// 上一个输入样本（插值左端点）
    prev: f32,
    primed: bool,
    /// 断流/复流包络：0 = 静音，1 = 正常。断流时硬切到 0 也是一次爆音，
    /// 所以用 2 ms 的淡出淡入把边界磨平。
    fade: f32,
}

impl Drift {
    fn new() -> Self {
        Self {
            ratio: 1.0,
            phase: 0.0,
            prev: 0.0,
            primed: false,
            fade: 0.0,
        }
    }

    /// 按缓冲偏差调步进：缓冲多就多消费一点，少就少消费一点。
    fn update(&mut self, buffered: usize) {
        let error = buffered as isize - TARGET_SAMPLES as isize;
        if error.unsigned_abs() <= DRIFT_BAND {
            self.ratio = 1.0;
            return;
        }
        let excess = error.unsigned_abs() - DRIFT_BAND;
        let delta = (excess as f32 * 0.00002).min(MAX_RATIO_DELTA);
        self.ratio = if error > 0 { 1.0 + delta } else { 1.0 - delta };
    }
}

impl AppCapture {
    pub fn start(pid: Option<u32>) -> Result<Self, String> {
        let stop = Arc::new(AtomicBool::new(false));
        let samples = Arc::new(Mutex::new(VecDeque::with_capacity(RING_SAMPLES)));
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<(), String>>();

        let thread = {
            let stop = stop.clone();
            let samples = samples.clone();
            std::thread::Builder::new()
                .name("rayspeak-appaudio".to_string())
                .spawn(move || run_capture(stop, samples, pid, ready_tx))
                .map_err(|error| format!("创建应用音频线程失败：{error}"))?
        };

        match ready_rx.recv_timeout(Duration::from_millis(1500)) {
            Ok(Ok(())) => Ok(Self {
                pid,
                stop,
                samples,
                thread: Some(thread),
                drift: Drift::new(),
                underruns: 0,
            }),
            Ok(Err(error)) => {
                stop.store(true, Ordering::Release);
                let _ = thread.join();
                Err(error)
            }
            Err(_) => {
                stop.store(true, Ordering::Release);
                Err("应用音频启动超时：目标应用可能没有声音输出或音频设备被独占".to_string())
            }
        }
    }

    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    /// 缓冲区里还有多少待混音的样本（用于诊断面板换算成毫秒）。
    pub fn buffered(&self) -> usize {
        self.samples.lock().map(|ring| ring.len()).unwrap_or(0)
    }

    /// 取不到新样本、只能沿用上一个值的帧数。
    pub fn underruns(&self) -> u64 {
        self.underruns
    }

    /// 把环形缓冲重采样成 `out.len()` 个单声道样本（永远写满）。
    ///
    /// 两套时钟必然漂移，这里用「相位 + 可变步进」做实时重采样：
    /// 缓冲偏高就把步进调到 1.000x~1.003x（多消费一点），偏低就 0.997x~1.0x。
    /// 死区内步进恒为 1.0，此时 `phase` 为 0，输出就是原始样本（零损失）。
    pub fn read_mono(&mut self, out: &mut [f32]) {
        if out.is_empty() {
            return;
        }
        let Ok(mut ring) = self.samples.lock() else {
            out.fill(0.0);
            return;
        };
        if ring.len() > HARD_MAX {
            let drop = ring.len() - TARGET_SAMPLES;
            ring.drain(..drop);
        }
        self.drift.update(ring.len());

        if !self.drift.primed {
            self.drift.prev = ring.pop_front().unwrap_or(0.0);
            self.drift.primed = true;
        }

        // 2 ms 淡入淡出：断流时不能把上一个样本突然丢给静音，复流时也不能
        // 从静音直接跳到波形——这两处硬跳变就是「咔嗒」。
        const FADE_STEP: f32 = 1.0 / (0.002 * SAMPLE_RATE as f32);
        for slot in out.iter_mut() {
            let Some(&next) = ring.front() else {
                self.drift.fade = (self.drift.fade - FADE_STEP).max(0.0);
                *slot = self.drift.prev * self.drift.fade;
                self.underruns = self.underruns.saturating_add(1);
                continue;
            };
            self.drift.fade = (self.drift.fade + FADE_STEP).min(1.0);
            *slot = (self.drift.prev + (next - self.drift.prev) * self.drift.phase)
                * self.drift.fade;
            self.drift.phase += self.drift.ratio;
            while self.drift.phase >= 1.0 {
                self.drift.phase -= 1.0;
                match ring.pop_front() {
                    Some(value) => self.drift.prev = value,
                    None => break,
                }
            }
        }
    }

    /// 停止采集：只置标志、丢弃句柄，不 join（线程会在一次 200 ms 事件等待
    /// 内退出并自行释放 IAudioClient，阻塞引擎线程会直接造成上行断帧）。
    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Release);
        self.thread = None;
        if let Ok(mut ring) = self.samples.lock() {
            ring.clear();
        }
    }
}

impl Drop for AppCapture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}

#[implement(IActivateAudioInterfaceCompletionHandler)]
struct ActivationHandler {
    done: Arc<(Mutex<bool>, std::sync::Condvar)>,
    client: Arc<Mutex<Option<IAudioClient>>>,
    error: Arc<Mutex<Option<String>>>,
}

impl IActivateAudioInterfaceCompletionHandler_Impl for ActivationHandler_Impl {
    fn ActivateCompleted(
        &self,
        operation: Ref<IActivateAudioInterfaceAsyncOperation>,
    ) -> windows::core::Result<()> {
        let mut status = windows::core::HRESULT(0);
        let mut activated: Option<windows::core::IUnknown> = None;
        if let Some(operation) = operation.as_ref() {
            unsafe {
                let _ = operation.GetActivateResult(&mut status, &mut activated);
            }
        }
        if status.is_ok() {
            match activated.and_then(|value| value.cast::<IAudioClient>().ok()) {
                Some(client) => *self.client.lock().unwrap() = Some(client),
                None => *self.error.lock().unwrap() = Some("应用音频接口类型不匹配".into()),
            }
        } else {
            *self.error.lock().unwrap() = Some(activation_error(status.0));
        }
        let (lock, condvar) = &*self.done;
        *lock.lock().unwrap() = true;
        condvar.notify_all();
        Ok(())
    }
}

fn activation_error(code: i32) -> String {
    let text = format!(
        "无法启动应用音频采集（0x{:08X}）。进程回环需要 Windows 10 2004（build 19041）及以上，\
         且目标应用必须正在通过默认播放设备出声",
        code
    );
    text
}

fn run_capture(
    stop: Arc<AtomicBool>,
    samples: Arc<Mutex<VecDeque<f32>>>,
    pid: Option<u32>,
    ready: std::sync::mpsc::Sender<Result<(), String>>,
) {
    use windows::Win32::System::Threading::{
        GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_ABOVE_NORMAL,
    };
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
    }
    let com = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let ok = com.is_ok();
    if let Err(error) = activate_and_capture(&stop, &samples, pid, &ready) {
        let _ = ready.send(Err(error));
    }
    if ok {
        unsafe { CoUninitialize() };
    }
}

fn activate_and_capture(
    stop: &Arc<AtomicBool>,
    samples: &Arc<Mutex<VecDeque<f32>>>,
    pid: Option<u32>,
    ready: &std::sync::mpsc::Sender<Result<(), String>>,
) -> Result<(), String> {
    let done = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
    let client_slot = Arc::new(Mutex::new(None));
    let error_slot = Arc::new(Mutex::new(None));
    let handler: IActivateAudioInterfaceCompletionHandler = ActivationHandler {
        done: done.clone(),
        client: client_slot.clone(),
        error: error_slot.clone(),
    }
    .into();

    let self_pid = unsafe { GetCurrentProcessId() };
    let (target_pid, mode) = match pid {
        Some(pid) => (pid, PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE),
        None => (self_pid, PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE),
    };
    let params = AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: target_pid,
                ProcessLoopbackMode: mode,
            },
        },
    };
    // 激活接口要求把参数装进 VT_BLOB 的 PROPVARIANT。windows-rs 的 PROPVARIANT
    // 实现了 Drop（PropVariantClear），VT_BLOB 的 pBlobData 会被按 CoTaskMemFree
    // 释放；所以这块内存必须由 CoTaskMemAlloc 分配，指向栈上会让进程崩堆。
    let params_size = std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>();
    let params_ptr = unsafe { CoTaskMemAlloc(params_size) } as *mut AUDIOCLIENT_ACTIVATION_PARAMS;
    if params_ptr.is_null() {
        return Err("无法分配应用音频激活参数".into());
    }
    unsafe { params_ptr.write(params) };
    let blob = PROPVARIANT {
        Anonymous: PROPVARIANT_0 {
            Anonymous: std::mem::ManuallyDrop::new(PROPVARIANT_0_0 {
                vt: VT_BLOB,
                wReserved1: 0,
                wReserved2: 0,
                wReserved3: 0,
                Anonymous: PROPVARIANT_0_0_0 {
                    blob: windows::Win32::System::Com::BLOB {
                        cbSize: params_size as u32,
                        pBlobData: params_ptr as *mut u8,
                    },
                },
            }),
        },
    };

    unsafe {
        ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(&blob as *const _),
            &handler,
        )
        .map_err(|error| format!("无法启动应用音频：{error}"))?;
    }

    {
        let (lock, condvar) = &*done;
        let mut finished = lock.lock().unwrap();
        let mut waited = Duration::ZERO;
        while !*finished {
            if waited >= Duration::from_secs(5) {
                // 超时后激活可能仍在进行：handler 与参数内存不能释放，
                // 交给系统在回调结束时自行收尾（很小的一次性泄漏）。
                std::mem::forget(blob);
                std::mem::forget(handler);
                return Err("激活应用音频接口超时".into());
            }
            let (next, timeout) = condvar
                .wait_timeout(finished, Duration::from_millis(200))
                .unwrap();
            finished = next;
            waited += Duration::from_millis(200);
            let _ = timeout;
        }
    }

    if let Some(error) = error_slot.lock().unwrap().take() {
        return Err(error);
    }
    let client = client_slot
        .lock()
        .unwrap()
        .take()
        .ok_or_else(|| "没有拿到应用音频客户端".to_string())?;

    let format = WAVEFORMATEX {
        wFormatTag: 3, // WAVE_FORMAT_IEEE_FLOAT
        nChannels: CHANNELS,
        nSamplesPerSec: SAMPLE_RATE,
        nAvgBytesPerSec: SAMPLE_RATE * CHANNELS as u32 * BYTES_PER_SAMPLE as u32,
        nBlockAlign: CHANNELS * BYTES_PER_SAMPLE,
        wBitsPerSample: BYTES_PER_SAMPLE * 8,
        cbSize: 0,
    };
    // 进程回环必须带 AUDCLNT_STREAMFLAGS_LOOPBACK（缺了会 AUDCLNT_E_INVALID_STREAM_FLAG），
    // period 为 0、buffer 时长非 0（200ms）。AUTOCONVERTPCM + SRC 让设备按我们的
    // 48 kHz / 立体声 / f32 输出，避免自己做重采样。
    let flags = AUDCLNT_STREAMFLAGS_EVENTCALLBACK
        | AUDCLNT_STREAMFLAGS_LOOPBACK
        | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
        | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
    unsafe {
        client
            .Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                flags,
                200 * 10_000,
                0,
                &format,
                None,
            )
            .map_err(|error| format!("应用音频初始化失败：{error}"))?;
    }
    let event = unsafe { CreateEventW(None, false, false, None) }
        .map_err(|error| format!("创建音频事件失败：{error}"))?;
    unsafe {
        client
            .SetEventHandle(event)
            .map_err(|error| format!("绑定音频事件失败：{error}"))?;
    }
    let capture: IAudioCaptureClient = unsafe {
        client
            .GetService()
            .map_err(|error| format!("获取音频采集接口失败：{error}"))?
    };
    unsafe {
        client
            .Start()
            .map_err(|error| format!("启动应用音频失败：{error}"))?;
    }
    let _ = ready.send(Ok(()));

    while !stop.load(Ordering::Acquire) {
        let waited = unsafe { WaitForSingleObject(event, 200) };
        if waited != WAIT_OBJECT_0 {
            continue;
        }
        loop {
            let packet_frames = match unsafe { capture.GetNextPacketSize() } {
                Ok(frames) => frames,
                Err(_) => break,
            };
            if packet_frames == 0 {
                break;
            }
            let mut data: *mut u8 = std::ptr::null_mut();
            let mut frames = 0u32;
            let mut flags = 0u32;
            let mut device_position = 0u64;
            let mut qpc_position = 0u64;
            if unsafe {
                capture.GetBuffer(
                    &mut data,
                    &mut frames,
                    &mut flags,
                    Some(&mut device_position),
                    Some(&mut qpc_position),
                )
            }
            .is_err()
            {
                break;
            }
            if frames > 0 {
                // AUDCLNT_BUFFERFLAGS_SILENT = 0x2
                let silent = flags & 0x2 != 0;
                let mut ring = match samples.lock() {
                    Ok(ring) => ring,
                    Err(_) => break,
                };
                if silent || data.is_null() {
                    for _ in 0..frames {
                        push_mono(&mut ring, 0.0);
                    }
                } else {
                    let count = frames as usize * CHANNELS as usize;
                    let slice =
                        unsafe { std::slice::from_raw_parts(data as *const f32, count) };
                    // 下混成立体声→单声道：语音上行只有一路单声道，编码器再把
                    // 单声道复制成双声道发出去（codec 5），没必要在这里保留声道。
                    for pair in slice.chunks_exact(CHANNELS as usize) {
                        push_mono(&mut ring, (pair[0] + pair[1]) * 0.5);
                    }
                }
            }
            let _ = unsafe { capture.ReleaseBuffer(frames) };
        }
    }

    unsafe {
        let _ = client.Stop();
    }
    unsafe {
        let _ = CloseHandle(event);
    }
    Ok(())
}

fn push_mono(ring: &mut VecDeque<f32>, value: f32) {
    if ring.len() >= RING_SAMPLES {
        ring.pop_front();
    }
    ring.push_back(value.clamp(-1.0, 1.0));
}

/// 枚举有音频会话的应用：默认播放设备上的会话 → 去重 → 进程名。
///
/// 保留「未在播放但会话还在」的应用（暂停中的播放器仍可选中，恢复播放就有声），
/// 只丢弃已过期的会话。正在出声的排在前面，界面不用另外排序。
pub fn list_targets() -> Result<Vec<AppTarget>, String> {
    let com = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let result = enumerate_targets();
    if com.is_ok() {
        unsafe { CoUninitialize() };
    }
    result
}

fn enumerate_targets() -> Result<Vec<AppTarget>, String> {
    let self_pid = unsafe { GetCurrentProcessId() };
    let mut targets: Vec<AppTarget> = Vec::new();
    unsafe {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                .map_err(|error| format!("无法创建音频设备枚举器：{error}"))?;
        let device = enumerator
            .GetDefaultAudioEndpoint(eRender, eConsole)
            .map_err(|error| format!("没有可用的播放设备：{error}"))?;
        let manager: IAudioSessionManager2 = device
            .Activate(CLSCTX_ALL, None)
            .map_err(|error| format!("音频会话管理器不可用：{error}"))?;
        let sessions = manager
            .GetSessionEnumerator()
            .map_err(|error| format!("无法枚举音频会话：{error}"))?;
        let count = sessions.GetCount().unwrap_or(0);
        for index in 0..count {
            let Ok(control) = sessions.GetSession(index) else {
                continue;
            };
            let Ok(control) = control.cast::<IAudioSessionControl2>() else {
                continue;
            };
            let pid = control.GetProcessId().unwrap_or(0);
            if pid == 0 || pid == self_pid {
                continue;
            }
            let state = control.GetState().unwrap_or(AudioSessionStateExpired);
            if state == AudioSessionStateExpired {
                continue;
            }
            if targets.iter().any(|target| target.pid == pid) {
                continue;
            }
            let (name, exe) = process_label(pid);
            targets.push(AppTarget {
                pid,
                name,
                exe,
                playing: state == AudioSessionStateActive,
            });
        }
    }
    // 正在出声的排前面，其余按名字排，用户一眼看到「现在能共享什么」。
    targets.sort_by(|a, b| {
        b.playing
            .cmp(&a.playing)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(targets)
}

/// 进程名（去掉扩展名）+ 完整可执行文件名。拿不到时退回 `进程 <pid>`，
/// 保证列表里不会出现空行。
fn process_label(pid: u32) -> (String, String) {
    let path = process_path(pid);
    let exe = path
        .as_ref()
        .and_then(|path| path.rsplit(['\\', '/']).next())
        .unwrap_or_default()
        .to_string();
    let stem = exe
        .rsplit_once('.')
        .map(|(stem, _)| stem.to_string())
        .unwrap_or_else(|| exe.clone());
    if stem.is_empty() {
        return (format!("进程 {pid}"), exe);
    }
    (friendly_name(&stem).unwrap_or(stem), exe)
}

/// 常见播放器/浏览器的可执行文件名对不上产品名，这里补一层映射；
/// 未收录的直接用进程名。
fn friendly_name(stem: &str) -> Option<String> {
    let lower = stem.to_lowercase();
    let known = match lower.as_str() {
        "qqmusic" => "QQ 音乐",
        "cloudmusic" => "网易云音乐",
        "kugou" => "酷狗音乐",
        "kwmusic" => "酷我音乐",
        "spotify" => "Spotify",
        "music.ui" | "applemusic" => "Apple Music",
        "foobar2000" => "foobar2000",
        "potplayermini64" | "potplayermini" => "PotPlayer",
        "vlc" => "VLC",
        "chrome" => "Chrome",
        "msedge" => "Edge",
        "firefox" => "Firefox",
        "bilibili" | "bilibilipt" => "哔哩哔哩",
        "wechat" | "weixin" => "微信",
        "qq" => "QQ",
        _ => return None,
    };
    Some(known.to_string())
}

fn process_path(pid: u32) -> Option<String> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buffer = [0u16; 512];
        let mut size = buffer.len() as u32;
        let result = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buffer.as_mut_ptr()),
            &mut size,
        );
        let _ = CloseHandle(handle);
        result.ok()?;
        if size == 0 {
            return None;
        }
        Some(String::from_utf16_lossy(&buffer[..size as usize]))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn capture_with(samples: Vec<f32>) -> AppCapture {
        AppCapture {
            pid: None,
            stop: Arc::new(AtomicBool::new(false)),
            samples: Arc::new(Mutex::new(samples.into())),
            thread: None,
            drift: Drift::new(),
            underruns: 0,
        }
    }

    // 死区内步进恒为 1.0：起播淡入结束后，输出必须与输入逐样本一致，
    // 不能有任何丢样/插值误差——那正是「电流声」的来源。
    #[test]
    fn deadband_is_sample_exact() {
        let input: Vec<f32> = (0..TARGET_SAMPLES)
            .map(|index| (index as f32 * 0.01).sin())
            .collect();
        let mut capture = capture_with(input.clone());
        let mut out = vec![0.0f32; 960];
        capture.read_mono(&mut out);
        assert_eq!(capture.underruns(), 0);
        // 前 2 ms 是淡入（0 → 1），之后必须完全透明。
        for index in 200..out.len() {
            let expected = input[index];
            assert!(
                (out[index] - expected).abs() < 1e-6,
                "第 {index} 个样本不一致：{} != {expected}",
                out[index]
            );
        }
    }

    // 缓冲偏多就把步进调快，偏少就调慢；死区内必须是 1.0（零损失）。
    #[test]
    fn drift_ratio_reacts_to_buffer_error() {
        let mut drift = Drift::new();
        drift.update(TARGET_SAMPLES);
        assert_eq!(drift.ratio, 1.0);
        drift.update(TARGET_SAMPLES + 2_000);
        assert!(drift.ratio > 1.0, "缓冲偏多要加速消费");
        drift.update(TARGET_SAMPLES - 2_000);
        assert!(drift.ratio < 1.0, "缓冲偏少要放慢消费");
        // 变速幅度必须有上限，否则音高会被人耳听出来。
        drift.update(TARGET_SAMPLES * 4);
        assert!(drift.ratio <= 1.0 + MAX_RATIO_DELTA + 1e-6);
    }

    // 缓冲真的断流时用 2 ms 淡出到静音（而不是硬切或保持直流），并计入断流样本。
    #[test]
    fn starvation_fades_out_without_step() {
        let input: Vec<f32> = vec![0.25; 1_200];
        let mut capture = capture_with(input);
        let mut out = vec![0.0f32; 960];
        capture.read_mono(&mut out); // 建立 prev，用掉 961 个样本
        capture.read_mono(&mut out); // 只剩 239 个样本，之后淡出
        assert!(capture.underruns() > 0, "断流必须计数");
        assert!(out.iter().all(|value| value.is_finite()));
        let tail = out[out.len() - 1];
        assert!(tail.abs() < 1e-6, "断流尾部应完全淡出到静音，实际 {tail}");
        // 相邻样本的最大跳变必须很小（没有台阶）。
        let max_step = out
            .windows(2)
            .map(|pair| (pair[1] - pair[0]).abs())
            .fold(0.0f32, f32::max);
        assert!(max_step < 0.01, "断流过程不应出现台阶，最大跳变 {max_step}");
    }
}
