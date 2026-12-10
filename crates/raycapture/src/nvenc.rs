//! NVENC 硬件 H.264 编码器封装。
//!
//! ## 为什么必须用绑定而不是手写 FFI
//!
//! `nvEncodeAPI64.dll` 只导出 10 个函数，核心入口是 `NvEncodeAPICreateInstance`
//! （函数表模式）。`NV_ENCODE_API_FUNCTION_LIST` 有 60+ 个函数指针，字段顺序极其敏感，
//! 手工定义会让函数指针错位——调用 `nvEncOpenEncodeSessionEx` 直接崩溃。
//! 这里用 [`mini_nvcodec`]：它用 bindgen 对官方 SDK 13.1 头文件做过全量 ABI 校验
//! （size/offset/enum），自带 12.0→13.1 的 API 版本阶梯与每个结构体的分版本 `_VER`。
//!
//! ## 版本宏的坑
//!
//! 头文件里 `NVENCAPI_STRUCT_VERSION(ver) = NVENCAPI_VERSION | (ver<<16) | (0x7<<28)`，
//! 少了高位的 `0x7<<28`，`NvEncodeAPICreateInstance` 一律返回 `INVALID_VERSION`。
//! [`mini_nvcodec::nvenc_ver`] 的 `NvencApiVersion` 已经把这些算好了，不要自己拼。
//!
//! ## 屏幕共享的参数选择
//!
//! - `LOW_LATENCY` 调优 + `frameIntervalP = 1`（无 B 帧）：WebRTC 要的是「立刻能发」。
//! - `repeatSPSPPS = 1`：每个 IDR 前带 SPS/PPS，观众丢包后能重新起播。
//! - `zeroReorderDelay = 1`：输出顺序即输入顺序，不用重排缓冲。
//! - `maxNumRefFrames = 1`：参考帧越少延迟越低，屏幕内容足够。

use std::ffi::CStr;
use std::ffi::c_void;

use mini_nvcodec::guids::*;
use mini_nvcodec::nvenc_sys::*;
use mini_nvcodec::nvenc_ver::{API_VERSION_LADDER, NvencApiVersion};
use mini_nvcodec::{try_init_nvenc, NvencApi};

use crate::error::{CaptureError, Result};

/// H.264 profile。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Profile {
    Baseline,
    Main,
    High,
}

/// 编码器配置。
#[derive(Debug, Clone)]
pub struct EncoderConfig {
    /// 编码输出尺寸。
    pub width: u32,
    pub height: u32,
    /// 输入纹理尺寸。与输出尺寸相同时不做缩放；不同时由 NVENC 在编码器内部缩放
    /// （采集仍然按显示器原生尺寸抓帧，只在编码这一段降分辨率）。
    pub input_width: u32,
    pub input_height: u32,
    /// 目标帧率。DXGI 按显示器刷新率交付，编码器按这个值做码控。
    pub fps: u32,
    /// 目标码率（bps）。
    pub bitrate: u32,
    /// 关键帧间隔（帧数）。60fps 下 60 = 1 秒一个 IDR。
    pub gop_length: u32,
    pub profile: Profile,
}

impl Default for EncoderConfig {
    fn default() -> Self {
        EncoderConfig {
            width: 1920,
            height: 1200,
            input_width: 1920,
            input_height: 1200,
            fps: 60,
            bitrate: 8_000_000,
            gop_length: 60,
            profile: Profile::Main,
        }
    }
}

/// 一帧的编码结果。
#[derive(Debug, Clone, Copy)]
pub struct EncodedFrame {
    /// 是否是关键帧（IDR）。
    pub is_keyframe: bool,
    /// 码流字节数。
    pub bytes: u32,
    /// 编码耗时（毫秒）。
    pub encode_ms: f64,
}

/// 编码器能力快照。
#[derive(Debug, Clone)]
pub struct Capabilities {
    pub max_width: i32,
    pub max_height: i32,
    pub max_mb_per_sec: i32,
    pub encoder_engines: i32,
    pub supports_cabac: bool,
}

/// NVENC 编码器。
pub struct NvencEncoder {
    api: &'static NvencApi,
    encoder: *mut c_void,
    rung: NvencApiVersion,
    bitstream: NV_ENC_OUTPUT_PTR,
    config: EncoderConfig,
    /// 当前配置的副本，重配置时要在它基础上改。
    nvenc_config: NV_ENC_CONFIG,
    frame_index: u32,
    /// 已注册的纹理。
    registered: NV_ENC_REGISTERED_PTR,
}

impl NvencEncoder {
    /// 用 D3D11 设备打开编码器。
    ///
    /// `device` 必须是 **NVIDIA 适配器**上的 D3D11 设备。用 Intel 核显的设备开会话
    /// 会返回 `NVENCSTATUS(1)` = `NO_ENCODE_DEVICE`。
    pub fn new(device: *mut c_void, config: EncoderConfig) -> Result<Self> {
        let api = try_init_nvenc()
            .ok_or_else(|| CaptureError::Nvenc("nvEncodeAPI64.dll 不可用（没有装 NVIDIA 驱动？）".into()))?;

        // ── 1. 打开会话，沿版本阶梯往下试 ──────────────────────────
        let mut encoder: *mut c_void = std::ptr::null_mut();
        let mut negotiated: Option<NvencApiVersion> = None;
        for rung in API_VERSION_LADDER {
            if rung > api.created_with {
                continue;
            }
            let mut open: NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS = unsafe { std::mem::zeroed() };
            open.version = rung.open_encode_session_ex_params_ver();
            open.deviceType = NV_ENC_DEVICE_TYPE::DIRECTX;
            open.device = device;
            open.apiVersion = rung.nvencapi_version();
            let status = unsafe { (api.nvEncOpenEncodeSessionEx)(&mut open, &mut encoder) };
            if status == NVENCSTATUS::SUCCESS {
                negotiated = Some(rung);
                break;
            }
            if status == NVENCSTATUS::ERR_INVALID_VERSION {
                if !encoder.is_null() {
                    unsafe { (api.nvEncDestroyEncoder)(encoder) };
                    encoder = std::ptr::null_mut();
                }
                continue;
            }
            let detail = last_error(api, encoder);
            return Err(CaptureError::Nvenc(format!(
                "nvEncOpenEncodeSessionEx 失败：{status:?}（{detail}）"
            )));
        }
        let rung = negotiated.ok_or_else(|| {
            CaptureError::Nvenc("没有任何一档 NVENC API 版本被驱动接受".into())
        })?;

        let mut me = NvencEncoder {
            api,
            encoder,
            rung,
            bitstream: std::ptr::null_mut(),
            config: config.clone(),
            nvenc_config: unsafe { std::mem::zeroed() },
            frame_index: 0,
            registered: std::ptr::null_mut(),
        };

        // ── 2. 取预设并按屏幕共享改参数 ────────────────────────────
        let mut preset: NV_ENC_PRESET_CONFIG = unsafe { std::mem::zeroed() };
        preset.version = rung.preset_config_ver();
        preset.presetCfg.version = rung.config_ver();
        let status = unsafe {
            (api.nvEncGetEncodePresetConfigEx)(
                encoder,
                NV_ENC_CODEC_H264_GUID,
                NV_ENC_PRESET_P4_GUID,
                NV_ENC_TUNING_INFO::LOW_LATENCY,
                &mut preset,
            )
        };
        me.check(status, "nvEncGetEncodePresetConfigEx")?;

        let mut cfg = preset.presetCfg;
        cfg.profileGUID = match config.profile {
            Profile::Baseline => NV_ENC_H264_PROFILE_BASELINE_GUID,
            Profile::Main => NV_ENC_H264_PROFILE_MAIN_GUID,
            Profile::High => NV_ENC_H264_PROFILE_HIGH_GUID,
        };
        cfg.gopLength = config.gop_length;
        cfg.frameIntervalP = 1; // 无 B 帧
        cfg.rcParams.rateControlMode = NV_ENC_PARAMS_RC_MODE::CBR;
        cfg.rcParams.averageBitRate = config.bitrate;
        cfg.rcParams.maxBitRate = config.bitrate;
        cfg.rcParams.set_zeroReorderDelay(1);
        unsafe {
            let h264 = &mut cfg.encodeCodecConfig.h264Config;
            h264.set_repeatSPSPPS(1); // 每个 IDR 前带 SPS/PPS，丢包后能重起播
            h264.idrPeriod = config.gop_length;
            h264.maxNumRefFrames = 1;
        }

        // ── 3. 初始化编码器 ───────────────────────────────────────
        let mut init: NV_ENC_INITIALIZE_PARAMS = unsafe { std::mem::zeroed() };
        init.version = rung.initialize_params_ver();
        init.encodeGUID = NV_ENC_CODEC_H264_GUID;
        init.presetGUID = NV_ENC_PRESET_P4_GUID;
        init.encodeWidth = config.width;
        init.encodeHeight = config.height;
        init.darWidth = config.width;
        init.darHeight = config.height;
        init.frameRateNum = config.fps;
        init.frameRateDen = 1;
        init.enableEncodeAsync = 0;
        init.enablePTD = 1;
        init.encodeConfig = &mut cfg;
        init.maxEncodeWidth = config.width;
        init.maxEncodeHeight = config.height;
        init.tuningInfo = NV_ENC_TUNING_INFO::LOW_LATENCY;
        let status = unsafe { (api.nvEncInitializeEncoder)(encoder, &mut init) };
        me.check(status, "nvEncInitializeEncoder")?;
        me.nvenc_config = cfg;

        // ── 4. 建码流缓冲 ─────────────────────────────────────────
        let mut cb: NV_ENC_CREATE_BITSTREAM_BUFFER = unsafe { std::mem::zeroed() };
        cb.version = rung.create_bitstream_buffer_ver();
        let status = unsafe { (api.nvEncCreateBitstreamBuffer)(encoder, &mut cb) };
        me.check(status, "nvEncCreateBitstreamBuffer")?;
        me.bitstream = cb.bitstreamBuffer;

        Ok(me)
    }

    fn check(&self, status: NVENCSTATUS, what: &str) -> Result<()> {
        if status == NVENCSTATUS::SUCCESS {
            return Ok(());
        }
        let detail = last_error(self.api, self.encoder);
        Err(CaptureError::Encode(format!("{what} 失败：{status:?}（{detail}）")))
    }

    /// 驱动支持的最高 NVENC API 版本，形如 `"13.0"`。
    pub fn driver_version(&self) -> String {
        format!(
            "{}.{}",
            self.api.max_supported_version >> 4,
            self.api.max_supported_version & 0xF
        )
    }

    /// 会话协商到的 API 版本。
    pub fn negotiated_version(&self) -> NvencApiVersion {
        self.rung
    }

    pub fn config(&self) -> &EncoderConfig {
        &self.config
    }

    /// 查询 H.264 编码器能力。
    pub fn capabilities(&self) -> Result<Capabilities> {
        let query = |cap: NV_ENC_CAPS| -> Result<i32> {
            let mut param: NV_ENC_CAPS_PARAM = unsafe { std::mem::zeroed() };
            param.version = self.rung.caps_param_ver();
            param.capsToQuery = cap;
            let mut value: std::os::raw::c_int = 0;
            let status = unsafe {
                (self.api.nvEncGetEncodeCaps)(self.encoder, NV_ENC_CODEC_H264_GUID, &mut param, &mut value)
            };
            self.check(status, "nvEncGetEncodeCaps")?;
            Ok(value)
        };
        Ok(Capabilities {
            max_width: query(NV_ENC_CAPS::WIDTH_MAX)?,
            max_height: query(NV_ENC_CAPS::HEIGHT_MAX)?,
            max_mb_per_sec: query(NV_ENC_CAPS::MB_PER_SEC_MAX)?,
            encoder_engines: query(NV_ENC_CAPS::NUM_ENCODER_ENGINES)?,
            supports_cabac: query(NV_ENC_CAPS::SUPPORT_CABAC)? != 0,
        })
    }

    /// 注册一张 D3D11 纹理。注册一次即可，之后每帧只做 映射 → 编码 → 解映射。
    pub fn register_texture(&mut self, texture: *mut c_void) -> Result<()> {
        if !self.registered.is_null() {
            self.unregister_texture()?;
        }
        let mut reg: NV_ENC_REGISTER_RESOURCE = unsafe { std::mem::zeroed() };
        reg.version = self.rung.register_resource_ver();
        reg.resourceType = NV_ENC_INPUT_RESOURCE_TYPE::DIRECTX;
        // 注册的是**输入纹理**的尺寸，可以和编码输出尺寸不同（此时 NVENC 内部缩放）。
        reg.width = self.config.input_width;
        reg.height = self.config.input_height;
        reg.pitch = 0;
        reg.subResourceIndex = 0;
        reg.resourceToRegister = texture;
        reg.bufferFormat = NV_ENC_BUFFER_FORMAT::ARGB;
        reg.bufferUsage = NV_ENC_BUFFER_USAGE::INPUT_IMAGE;
        let status = unsafe { (self.api.nvEncRegisterResource)(self.encoder, &mut reg) };
        self.check(status, "nvEncRegisterResource")?;
        self.registered = reg.registeredResource;
        Ok(())
    }

    pub fn unregister_texture(&mut self) -> Result<()> {
        if self.registered.is_null() {
            return Ok(());
        }
        let status = unsafe { (self.api.nvEncUnregisterResource)(self.encoder, self.registered) };
        self.registered = std::ptr::null_mut();
        self.check(status, "nvEncUnregisterResource")
    }

    /// 编码一帧。码流以 Annex-B 形式追加到 `out`。
    ///
    /// 调用前必须已经 [`Self::register_texture`]。
    pub fn encode(&mut self, out: &mut Vec<u8>) -> Result<EncodedFrame> {
        if self.registered.is_null() {
            return Err(CaptureError::Encode("还没有注册输入纹理".into()));
        }
        let start = std::time::Instant::now();

        // 映射
        let mut map: NV_ENC_MAP_INPUT_RESOURCE = unsafe { std::mem::zeroed() };
        map.version = self.rung.map_input_resource_ver();
        map.registeredResource = self.registered;
        let status = unsafe { (self.api.nvEncMapInputResource)(self.encoder, &mut map) };
        self.check(status, "nvEncMapInputResource")?;

        let result = self.encode_mapped(map.mappedResource, out);

        let status = unsafe { (self.api.nvEncUnmapInputResource)(self.encoder, map.mappedResource) };
        self.check(status, "nvEncUnmapInputResource")?;

        let mut frame = result?;
        frame.encode_ms = start.elapsed().as_secs_f64() * 1000.0;
        self.frame_index = self.frame_index.wrapping_add(1);
        Ok(frame)
    }

    /// 强制下一帧为关键帧（观众刚连上、或检测到丢包时用）。
    pub fn force_keyframe(&mut self) -> Result<()> {
        self.reconfigure(self.config.bitrate, true)
    }

    /// 运行时改码率（多观众时按人数降码率）。
    ///
    /// `force_idr` 为 true 时下一帧强制为 IDR，新参数立刻对观众生效。
    pub fn reconfigure(&mut self, bitrate: u32, force_idr: bool) -> Result<()> {
        self.config.bitrate = bitrate;
        self.nvenc_config.rcParams.averageBitRate = bitrate;
        self.nvenc_config.rcParams.maxBitRate = bitrate;

        let mut params: NV_ENC_RECONFIGURE_PARAMS = unsafe { std::mem::zeroed() };
        params.version = self.rung.reconfigure_params_ver();
        params.reInitEncodeParams.version = self.rung.initialize_params_ver();
        params.reInitEncodeParams.encodeGUID = NV_ENC_CODEC_H264_GUID;
        params.reInitEncodeParams.presetGUID = NV_ENC_PRESET_P4_GUID;
        params.reInitEncodeParams.encodeWidth = self.config.width;
        params.reInitEncodeParams.encodeHeight = self.config.height;
        params.reInitEncodeParams.darWidth = self.config.width;
        params.reInitEncodeParams.darHeight = self.config.height;
        params.reInitEncodeParams.frameRateNum = self.config.fps;
        params.reInitEncodeParams.frameRateDen = 1;
        params.reInitEncodeParams.enableEncodeAsync = 0;
        params.reInitEncodeParams.enablePTD = 1;
        params.reInitEncodeParams.encodeConfig = &mut self.nvenc_config;
        params.reInitEncodeParams.maxEncodeWidth = self.config.width;
        params.reInitEncodeParams.maxEncodeHeight = self.config.height;
        params.reInitEncodeParams.tuningInfo = NV_ENC_TUNING_INFO::LOW_LATENCY;
        params.set_resetEncoder(0);
        params.set_forceIDR(if force_idr { 1 } else { 0 });

        let status = unsafe { (self.api.nvEncReconfigureEncoder)(self.encoder, &mut params) };
        self.check(status, "nvEncReconfigureEncoder")
    }

    fn encode_mapped(&self, mapped: NV_ENC_INPUT_PTR, out: &mut Vec<u8>) -> Result<EncodedFrame> {
        let mut pic: NV_ENC_PIC_PARAMS = unsafe { std::mem::zeroed() };
        pic.version = self.rung.pic_params_ver();
        pic.inputWidth = self.config.input_width;
        pic.inputHeight = self.config.input_height;
        pic.inputPitch = 0;
        pic.encodePicFlags = 0;
        pic.frameIdx = self.frame_index;
        pic.inputTimeStamp = self.frame_index as u64;
        pic.inputDuration = 1;
        pic.inputBuffer = mapped;
        pic.outputBitstream = self.bitstream;
        pic.bufferFmt = NV_ENC_BUFFER_FORMAT::ARGB;
        pic.pictureStruct = NV_ENC_PIC_STRUCT::FRAME;
        let status = unsafe { (self.api.nvEncEncodePicture)(self.encoder, &mut pic) };
        self.check(status, "nvEncEncodePicture")?;

        let mut lock: NV_ENC_LOCK_BITSTREAM = unsafe { std::mem::zeroed() };
        lock.version = self.rung.lock_bitstream_ver();
        lock.outputBitstream = self.bitstream;
        lock.set_doNotWait(0);
        let status = unsafe { (self.api.nvEncLockBitstream)(self.encoder, &mut lock) };
        self.check(status, "nvEncLockBitstream")?;

        let bytes = unsafe {
            std::slice::from_raw_parts(
                lock.bitstreamBufferPtr as *const u8,
                lock.bitstreamSizeInBytes as usize,
            )
        };
        out.extend_from_slice(bytes);
        let frame = EncodedFrame {
            is_keyframe: matches!(lock.pictureType, NV_ENC_PIC_TYPE::IDR | NV_ENC_PIC_TYPE::I),
            bytes: lock.bitstreamSizeInBytes,
            encode_ms: 0.0,
        };

        let status = unsafe { (self.api.nvEncUnlockBitstream)(self.encoder, self.bitstream) };
        self.check(status, "nvEncUnlockBitstream")?;
        Ok(frame)
    }
}

// 编码器内部是裸指针与 COM 对象，但整个生命周期内只被一个线程独占使用
// （没有内部线程，也不共享），所以跨线程「移动」是安全的。共享引用仍不安全，
// `ScreenEncoder` 因此不实现 `Sync`。
unsafe impl Send for NvencEncoder {}

impl Drop for NvencEncoder {
    fn drop(&mut self) {
        let _ = self.unregister_texture();
        unsafe {
            if !self.bitstream.is_null() {
                (self.api.nvEncDestroyBitstreamBuffer)(self.encoder, self.bitstream);
                self.bitstream = std::ptr::null_mut();
            }
            if !self.encoder.is_null() {
                (self.api.nvEncDestroyEncoder)(self.encoder);
                self.encoder = std::ptr::null_mut();
            }
        }
    }
}

fn last_error(api: &NvencApi, encoder: *mut c_void) -> String {
    if encoder.is_null() {
        return "(编码器句柄为空)".into();
    }
    unsafe {
        let s = (api.nvEncGetLastErrorString)(encoder);
        if s.is_null() {
            "(null)".into()
        } else {
            CStr::from_ptr(s).to_string_lossy().into_owned()
        }
    }
}
