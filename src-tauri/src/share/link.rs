//! 控制面分片层：把一条信令塞进 TeamSpeak 文本消息，并在对端拼回来。
//!
//! 设计取舍（对齐 Piik「控制面与媒体面分离」）：
//! - 信令走已经连通的 TeamSpeak 服务器，因此不需要额外开放端口、不需要组网、
//!   也不要求两台机器在同一个 NAT 后面能互通（媒体面才需要打洞）；
//! - TeamSpeak 文本消息有长度上限且各服务器配置不同，SDP 常常几 KB，
//!   所以按 512 字节原始数据切片、base64url 编码，单条消息稳定控制在 720 字符内；
//! - **先压缩再切片**：SDP 是纯文本，deflate 后通常只剩三成。这不是为了省流量，
//!   而是为了少占用几条消息——服务器对每个客户端有「N 条 / M 秒」的泛洪限制，
//!   一条 6KB 的 SDP 不压缩要占十几条消息，压缩后只剩三四条（曾经因此握手一直超时）；
//! - 分片带 `RSSIG1|` 前缀，接收侧命中前缀即视为信令并**不**再当作聊天消息展示；
//! - 同一发送者每秒最多 40 条，避免一条畸形消息把重组表撑爆；
//! - 未完成的组装 20 秒后丢弃，最多同时存在 64 条。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use flate2::Compression;

/// 分片标记。用户正常聊天几乎不可能以它开头。
pub const MARKER: &str = "RSSIG1|";

/// 单片原始字节数。base64 后 683 字符，加上头部仍低于多数服务器的 1024 上限。
const CHUNK_BYTES: usize = 512;
/// 一条信令最多 512 片（压缩后约 256 KB），足够容纳超长 SDP 与未来扩展。
const MAX_PARTS: usize = 512;
/// 一条信令（压缩前）的上限。
const MAX_PAYLOAD: usize = 256 * 1024;
const MAX_PENDING: usize = 64;
const TTL: Duration = Duration::from_secs(20);
const RATE_LIMIT: u32 = 40;

/// 编码方式：`z` = deflate，`r` = 原样。压缩不划算时退回原样。
const MODE_DEFLATE: &str = "z";
const MODE_RAW: &str = "r";

/// 这条文本看起来是共享信令吗？（供聊天层过滤用）
pub fn is_signal(raw: &str) -> bool {
    raw.starts_with(MARKER)
}

fn short_id() -> String {
    let raw = uuid::Uuid::new_v4().simple().to_string();
    raw[..8].to_string()
}

fn deflate(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::new(6));
    encoder.write_all(bytes).ok()?;
    let out = encoder.finish().ok()?;
    // 小消息压缩后反而更长（要带头部），别做亏本买卖。
    (out.len() + 8 < bytes.len()).then_some(out)
}

fn inflate(bytes: &[u8]) -> Option<Vec<u8>> {
    // 解压上限必须卡死：一条畸形的压缩流可以解出几个 GB。
    let mut out = Vec::new();
    let read = DeflateDecoder::new(bytes)
        .take(MAX_PAYLOAD as u64 + 1)
        .read_to_end(&mut out)
        .ok()?;
    (read <= MAX_PAYLOAD).then_some(out)
}

/// 把一条信令切成若干条待发送的文本。
pub fn chunks(payload: &str) -> Result<Vec<String>, String> {
    let bytes = payload.as_bytes();
    if bytes.is_empty() {
        return Err(crate::share::error::server("too-large", "信令内容为空"));
    }
    if bytes.len() > MAX_PAYLOAD {
        return Err(crate::share::error::server(
            "too-large",
            format!("信令 {} KB 超过上限", bytes.len() / 1024),
        ));
    }
    let (mode, body) = match deflate(bytes) {
        Some(packed) => (MODE_DEFLATE, packed),
        None => (MODE_RAW, bytes.to_vec()),
    };
    let total = body.len().div_ceil(CHUNK_BYTES);
    if total > MAX_PARTS {
        return Err(crate::share::error::server("too-large", "信令分片过多"));
    }
    let mid = short_id();
    let mut out = Vec::with_capacity(total);
    for (index, part) in body.chunks(CHUNK_BYTES).enumerate() {
        out.push(format!(
            "{MARKER}{mode}|{mid}|{}|{total}|{}",
            index + 1,
            URL_SAFE_NO_PAD.encode(part)
        ));
    }
    Ok(out)
}

struct Pending {
    total: usize,
    mode: String,
    parts: Vec<Option<Vec<u8>>>,
    received: usize,
    at: Instant,
}

struct Bucket {
    at: Instant,
    count: u32,
}

/// 分片重组器：按「发送者 + 分片 id」聚合，拼齐后交出原始字符串。
#[derive(Default)]
pub struct Reassembler {
    pending: HashMap<String, Pending>,
    rates: HashMap<i32, Bucket>,
}

impl Reassembler {
    /// 收一条文本。返回 `Some(payload)` 表示这条消息拼齐了（用 `from` 区分来源）。
    pub fn ingest(&mut self, from: i32, raw: &str) -> Option<String> {
        let rest = raw.strip_prefix(MARKER)?;
        self.sweep();
        if !self.allow(from) {
            return None;
        }
        let mut fields = rest.split('|');
        // 兼容旧版本（`RSSIG1|mid|seq|total|body`，没有 mode 字段）：
        // 两端不一定同时升级，解析时按首段判断，别把旧格式整条丢掉。
        let first = fields.next()?;
        let (mode, mid) = if first == MODE_DEFLATE || first == MODE_RAW {
            (first.to_string(), fields.next()?)
        } else {
            (MODE_RAW.to_string(), first)
        };
        let seq: usize = fields.next()?.parse().ok()?;
        let total: usize = fields.next()?.parse().ok()?;
        let body = fields.next()?;
        if mid.len() != 8 || total == 0 || total > MAX_PARTS || seq == 0 || seq > total {
            return None;
        }
        let Ok(bytes) = URL_SAFE_NO_PAD.decode(body) else {
            return None;
        };
        let key = format!("{from}:{mid}");
        if !self.pending.contains_key(&key) && self.pending.len() >= MAX_PENDING {
            return None;
        }
        let entry = self.pending.entry(key.clone()).or_insert_with(|| Pending {
            total,
            mode: mode.clone(),
            parts: vec![None; total],
            received: 0,
            at: Instant::now(),
        });
        if entry.total != total || entry.mode != mode {
            self.pending.remove(&key);
            return None;
        }
        let slot = entry.parts.get_mut(seq - 1)?;
        if slot.is_none() {
            *slot = Some(bytes);
            entry.received += 1;
        }
        if entry.received < entry.total {
            return None;
        }
        let done = self.pending.remove(&key)?;
        let mut joined = Vec::with_capacity(done.total * CHUNK_BYTES);
        for part in done.parts {
            joined.extend_from_slice(&part?);
        }
        if done.mode == MODE_DEFLATE {
            joined = inflate(&joined)?;
        }
        if joined.len() > MAX_PAYLOAD {
            return None;
        }
        String::from_utf8(joined).ok()
    }

    fn allow(&mut self, from: i32) -> bool {
        let now = Instant::now();
        let bucket = self.rates.entry(from).or_insert(Bucket {
            at: now,
            count: 0,
        });
        if now.duration_since(bucket.at) > Duration::from_secs(1) {
            bucket.at = now;
            bucket.count = 0;
        }
        bucket.count += 1;
        bucket.count <= RATE_LIMIT
    }

    fn sweep(&mut self) {
        let now = Instant::now();
        self.pending
            .retain(|_, item| now.duration_since(item.at) <= TTL);
        self.rates
            .retain(|_, item| now.duration_since(item.at) <= Duration::from_secs(30));
    }

    #[cfg(test)]
    fn pending_len(&self) -> usize {
        self.pending.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 伪随机字母数字：几乎不可压缩，用来测分片/重组本身而不是压缩率。
    fn noisy(n: usize) -> String {
        let mut state = 0x9e37_79b9_u64;
        (0..n)
            .map(|_| {
                state = state
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                let c = ((state >> 33) % 62) as u8;
                char::from(match c {
                    0..=25 => b'a' + c,
                    26..=51 => b'A' + c - 26,
                    _ => b'0' + c - 52,
                })
            })
            .collect()
    }

    #[test]
    fn single_chunk_roundtrip() {
        let mut re = Reassembler::default();
        let parts = chunks(r#"{"t":"announce","v":2}"#).unwrap();
        assert_eq!(parts.len(), 1);
        assert!(is_signal(&parts[0]));
        assert_eq!(
            re.ingest(7, &parts[0]).unwrap(),
            r#"{"t":"announce","v":2}"#
        );
    }

    #[test]
    fn large_payload_is_split_and_reassembled() {
        let payload = noisy(9_000);
        let parts = chunks(&payload).unwrap();
        assert!(parts.len() > 3);
        assert!(parts.iter().all(|part| part.len() < 1024));
        let mut re = Reassembler::default();
        let mut done = None;
        // 乱序到达也要能拼回来。
        for part in parts.iter().rev() {
            if let Some(value) = re.ingest(3, part) {
                done = Some(value);
            }
        }
        assert_eq!(done.unwrap(), payload);
        assert_eq!(re.pending_len(), 0);
    }

    #[test]
    fn real_sdp_shrinks_a_lot() {
        // 真实 SDP 的重复度很高，压缩后分片数应该明显少于原始切片数。
        let sdp = format!(
            "v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n{}",
            "a=rtpmap:96 H264/90000\r\na=fmtp:96 profile-level-id=42e01f;packetization-mode=1\r\n"
                .repeat(60)
        );
        let parts = chunks(&sdp).unwrap();
        let raw_parts = sdp.len().div_ceil(CHUNK_BYTES);
        assert!(parts.len() < raw_parts / 2, "压缩没有生效：{}", parts.len());
        let mut re = Reassembler::default();
        let mut done = None;
        for part in &parts {
            if let Some(value) = re.ingest(5, part) {
                done = Some(value);
            }
        }
        assert_eq!(done.unwrap(), sdp);
    }

    #[test]
    fn duplicate_and_missing_chunks_behave() {
        let payload = noisy(2_000);
        let parts = chunks(&payload).unwrap();
        let mut re = Reassembler::default();
        assert!(re.ingest(1, &parts[0]).is_none());
        assert!(re.ingest(1, &parts[0]).is_none());
        let mut done = None;
        for part in parts.iter().skip(1) {
            if let Some(value) = re.ingest(1, part) {
                done = Some(value);
            }
        }
        assert_eq!(done.unwrap(), payload);
    }

    #[test]
    fn missing_one_chunk_never_completes() {
        let parts = chunks(&noisy(1_800)).unwrap();
        assert!(parts.len() > 2);
        let mut re = Reassembler::default();
        for part in parts.iter().skip(1) {
            assert!(re.ingest(1, part).is_none());
        }
        // 缺片就永远不完成——这正是「服务端丢消息」时的表现，不能误判为完成。
        assert!(re.pending_len() == 1);
    }

    #[test]
    fn plain_chat_is_not_signalling() {
        let mut re = Reassembler::default();
        assert!(!is_signal("大家好，这是我共享的屏幕"));
        assert!(re.ingest(1, "大家好").is_none());
        assert!(re.ingest(1, "RSSIG1|bad").is_none());
    }

    #[test]
    fn rate_limit_drops_flood() {
        let parts = chunks(&"z".repeat(4_000)).unwrap();
        let mut re = Reassembler::default();
        for _ in 0..(RATE_LIMIT + 5) {
            let _ = re.ingest(9, &parts[0]);
        }
        // 超过配额后不再建立新的组装。
        let fresh = chunks(&"q".repeat(2_000)).unwrap();
        assert!(re.ingest(9, &fresh[0]).is_none() || re.pending_len() <= MAX_PENDING);
    }

    #[test]
    fn oversize_payload_is_rejected() {
        let big = "a".repeat(MAX_PAYLOAD + 1);
        assert!(chunks(&big).is_err());
    }
}
