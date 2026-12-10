//! H.264 Annex-B 码流工具：NAL 切分、逐帧切分、SPS 解析。
//!
//! ## 逐帧切分为什么容易错
//!
//! NVENC 输出的 Annex-B 码流是「参数集 + 切片」连续拼接的。要喂给 WebRTC
//! （`TrackLocalStaticSample::write_sample` 接收**一帧的完整比特流**）就必须自己切帧。
//!
//! 正确规则：SPS(7) / PPS(8) / SEI(6) 属于**后面**那个 VCL NAL(1/5)，不能单独成帧。
//! 只有「当前帧已经出现过 VCL，又遇到新的 VCL」才切分。切错的话首帧会只剩
//! 26 字节的 SPS/PPS，观众端解不出任何画面。

/// NAL 单元类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NalType {
    /// 非 IDR 切片。
    Slice,
    /// IDR 切片（关键帧）。
    Idr,
    /// 补充增强信息。
    Sei,
    /// 序列参数集。
    Sps,
    /// 图像参数集。
    Pps,
    /// 访问单元分隔符。
    Aud,
    /// 其它类型，携带原始编号。
    Other(u8),
}

impl NalType {
    pub fn from_byte(b: u8) -> Self {
        match b & 0x1f {
            1 => NalType::Slice,
            5 => NalType::Idr,
            6 => NalType::Sei,
            7 => NalType::Sps,
            8 => NalType::Pps,
            9 => NalType::Aud,
            other => NalType::Other(other),
        }
    }

    /// 是否是视频编码层（真正承载图像数据）。
    pub fn is_vcl(&self) -> bool {
        matches!(self, NalType::Slice | NalType::Idr)
    }

    pub fn name(&self) -> &'static str {
        match self {
            NalType::Slice => "非IDR切片",
            NalType::Idr => "IDR切片",
            NalType::Sei => "SEI",
            NalType::Sps => "SPS",
            NalType::Pps => "PPS",
            NalType::Aud => "AUD",
            NalType::Other(_) => "其它",
        }
    }
}

/// 一个 NAL 单元在缓冲区里的位置。
#[derive(Debug, Clone, Copy)]
pub struct NalSpan {
    /// NAL 头（类型字节）在缓冲区里的偏移。
    pub start: usize,
    /// NAL 结束偏移（不含）。
    pub end: usize,
    pub nal_type: NalType,
}

impl NalSpan {
    pub fn len(&self) -> usize {
        self.end - self.start
    }

    pub fn is_empty(&self) -> bool {
        self.end <= self.start
    }
}

/// 找出缓冲区里所有 NAL 的位置。
///
/// 同时支持 3 字节（`00 00 01`）和 4 字节（`00 00 00 01`）起始码。
pub fn find_nals(data: &[u8]) -> Vec<NalSpan> {
    let mut starts: Vec<usize> = Vec::new();
    let mut i = 0usize;
    while i + 2 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            starts.push(i + 3);
            i += 3;
        } else {
            i += 1;
        }
    }
    let mut out = Vec::with_capacity(starts.len());
    for (k, &start) in starts.iter().enumerate() {
        let mut end = if k + 1 < starts.len() {
            // 下一个起始码可能带前导 0，要回退掉。
            let mut e = starts[k + 1] - 3;
            while e > start && data[e - 1] == 0 {
                e -= 1;
            }
            e
        } else {
            data.len()
        };
        while end > start && data[end - 1] == 0 {
            end -= 1;
        }
        if end > start {
            out.push(NalSpan {
                start,
                end,
                nal_type: NalType::from_byte(data[start]),
            });
        }
    }
    out
}

/// 取出所有 NAL 的内容切片。
pub fn split_nals(data: &[u8]) -> Vec<&[u8]> {
    find_nals(data).into_iter().map(|s| &data[s.start..s.end]).collect()
}

/// 把一段 Annex-B 码流切成一帧一帧。
///
/// 返回的每一帧都是**完整可解码**的：参数集（SPS/PPS/SEI）跟随后面的 VCL NAL。
/// 输入必须正好是整数帧（NVENC 每次 `encode()` 追加的就是一整帧），
/// 但函数本身对边界做了容错。
pub fn split_frames(data: &[u8]) -> Vec<&[u8]> {
    let nals = find_nals(data);
    if nals.is_empty() {
        return Vec::new();
    }
    let mut frames = Vec::new();
    // 帧的起点：第一个 NAL 的起始码位置。
    let mut frame_start = data[..nals[0].start]
        .iter()
        .rposition(|&b| b != 0)
        .map(|p| p + 1)
        .unwrap_or(0);
    let mut seen_vcl = false;
    let mut last_vcl_end = frame_start;

    for nal in &nals {
        if nal.nal_type.is_vcl() {
            if seen_vcl {
                // 上一帧结束于上一个 VCL 的结尾。
                frames.push(&data[frame_start..last_vcl_end]);
                frame_start = last_vcl_end;
            }
            seen_vcl = true;
        }
        last_vcl_end = nal.end;
    }
    if seen_vcl {
        frames.push(&data[frame_start..data.len()]);
    }
    frames
}

/// 一帧是否包含关键帧切片。
pub fn is_keyframe(data: &[u8]) -> bool {
    find_nals(data).iter().any(|n| n.nal_type == NalType::Idr)
}

/// 取出码流里的 SPS。
pub fn find_sps(data: &[u8]) -> Option<&[u8]> {
    split_nals(data).into_iter().find(|n| !n.is_empty() && n[0] & 0x1f == 7)
}

/// SPS 里解析出的关键信息。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpsInfo {
    pub width: u32,
    pub height: u32,
    pub profile_idc: u8,
    pub level_idc: u8,
    /// 约束标志位（SPS 第 3 字节）。
    pub constraint_flags: u8,
}

impl SpsInfo {
    /// SDP fmtp 用的 `profile-level-id`（6 位十六进制）。
    pub fn profile_level_id(&self) -> String {
        format!("{:02x}{:02x}{:02x}", self.profile_idc, self.constraint_flags, self.level_idc)
    }

    pub fn profile_name(&self) -> &'static str {
        match self.profile_idc {
            66 => "Baseline",
            77 => "Main",
            100 => "High",
            110 => "High 10",
            122 => "High 4:2:2",
            244 => "High 4:4:4 Predictive",
            _ => "未知",
        }
    }

    /// Level 编号转成 `x.y` 形式（level_idc 30 = 3.0，41 = 4.1）。
    pub fn level_name(&self) -> String {
        format!("{}.{}", self.level_idc / 10, self.level_idc % 10)
    }
}

struct BitReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> BitReader<'a> {
    fn bit(&mut self) -> u32 {
        let b = (self.data[self.pos >> 3] >> (7 - (self.pos & 7))) & 1;
        self.pos += 1;
        b as u32
    }

    fn bits(&mut self, n: u32) -> u32 {
        let mut v = 0u32;
        for _ in 0..n {
            v = (v << 1) | self.bit();
        }
        v
    }

    /// 指数哥伦布无符号编码。
    fn ue(&mut self) -> u32 {
        let mut zeros = 0u32;
        while self.bit() == 0 {
            zeros += 1;
            if zeros > 32 {
                return 0;
            }
        }
        ((1u64 << zeros) as u32 - 1) + self.bits(zeros)
    }

    /// 指数哥伦布有符号编码。
    fn se(&mut self) -> i32 {
        let v = self.ue();
        if v % 2 == 1 {
            ((v + 1) / 2) as i32
        } else {
            -((v / 2) as i32)
        }
    }
}

/// 去掉防竞争字节（emulation prevention bytes）。
fn unescape_rbsp(nal: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(nal.len());
    let mut i = 0usize;
    while i < nal.len() {
        if i + 2 < nal.len() && nal[i] == 0 && nal[i + 1] == 0 && nal[i + 2] == 3 {
            out.push(0);
            out.push(0);
            i += 3;
        } else {
            out.push(nal[i]);
            i += 1;
        }
    }
    out
}

fn skip_scaling_list(br: &mut BitReader, size: u32) {
    let mut last = 8i32;
    let mut next = 8i32;
    for _ in 0..size {
        if next != 0 {
            let delta = br.se();
            next = (last + delta + 256) % 256;
        }
        last = if next == 0 { last } else { next };
    }
}

/// 解析 SPS，返回分辨率与 profile/level。
pub fn parse_sps(nal: &[u8]) -> Option<SpsInfo> {
    if nal.is_empty() || nal[0] & 0x1f != 7 {
        return None;
    }
    let rbsp = unescape_rbsp(&nal[1..]);
    let mut br = BitReader { data: &rbsp, pos: 0 };
    let profile = br.bits(8) as u8;
    let constraint = br.bits(8) as u8;
    let level = br.bits(8) as u8;
    let _sps_id = br.ue();

    let mut chroma = 1u32;
    if matches!(profile, 100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135) {
        chroma = br.ue();
        if chroma == 3 {
            br.bit();
        }
        br.ue();
        br.ue();
        br.bit();
        if br.bit() == 1 {
            let n = if chroma != 3 { 8 } else { 12 };
            for i in 0..n {
                if br.bit() == 1 {
                    skip_scaling_list(&mut br, if i < 6 { 16 } else { 64 });
                }
            }
        }
    }

    br.ue(); // log2_max_frame_num_minus4
    let poc_type = br.ue();
    if poc_type == 0 {
        br.ue();
    } else if poc_type == 1 {
        br.bit();
        br.se();
        br.se();
        let n = br.ue();
        for _ in 0..n {
            br.se();
        }
    }
    br.ue(); // max_num_ref_frames
    br.bit(); // gaps_in_frame_num_value_allowed_flag
    let width_mbs = br.ue() + 1;
    let height_units = br.ue() + 1;
    let frame_mbs_only = br.bit();
    if frame_mbs_only == 0 {
        br.bit();
    }
    br.bit(); // direct_8x8_inference_flag
    let (mut cl, mut cr, mut ct, mut cb) = (0u32, 0u32, 0u32, 0u32);
    if br.bit() == 1 {
        cl = br.ue();
        cr = br.ue();
        ct = br.ue();
        cb = br.ue();
    }
    let sub_w = if chroma == 3 { 1 } else { 2 };
    let sub_h = if chroma == 1 { 2 } else { 1 };
    Some(SpsInfo {
        width: width_mbs * 16 - sub_w * (cl + cr),
        height: height_units * 16 * (2 - frame_mbs_only) - sub_h * (ct + cb),
        profile_idc: profile,
        level_idc: level,
        constraint_flags: constraint,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// SPS(7) + PPS(8) + IDR(5) 应当切成一帧，而不是把 SPS/PPS 单独切出去。
    #[test]
    fn parameter_sets_follow_their_vcl() {
        let stream = [
            0, 0, 0, 1, 0x67, 0xAA, // SPS
            0, 0, 0, 1, 0x68, 0xBB, // PPS
            0, 0, 0, 1, 0x65, 0xCC, // IDR
            0, 0, 0, 1, 0x41, 0xDD, // 非 IDR 切片
        ];
        let frames = split_frames(&stream);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].len(), 17, "首帧必须包含 SPS + PPS + IDR");
        assert_eq!(frames[1].len(), 6);
        assert!(is_keyframe(frames[0]));
        assert!(!is_keyframe(frames[1]));
    }

    /// 只有参数集没有切片时不应该产生空帧。
    #[test]
    fn parameter_sets_alone_produce_no_frame() {
        let stream = [0, 0, 0, 1, 0x67, 0xAA, 0, 0, 0, 1, 0x68, 0xBB];
        assert!(split_frames(&stream).is_empty());
    }

    /// 3 字节起始码也要能识别。
    #[test]
    fn three_byte_start_code() {
        let stream = [0, 0, 1, 0x65, 0xAA, 0, 0, 1, 0x41, 0xBB];
        let nals = find_nals(&stream);
        assert_eq!(nals.len(), 2);
        assert_eq!(nals[0].nal_type, NalType::Idr);
        assert_eq!(nals[1].nal_type, NalType::Slice);
    }
}
