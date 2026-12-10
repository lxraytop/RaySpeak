//! 自解压载荷：安装器把要安装的文件压缩后追加在自身 exe 尾部，
//! 运行时从尾部索引读出条目并流式解压，边写边报进度。
//!
//! 文件布局（从文件头到文件尾）：
//!
//! ```text
//! [PE 可执行文件][条目数据块 ...][索引 JSON][索引长度 u32 LE][魔数 8 字节]
//! ```
//!
//! 索引里的 offset 是相对文件头的绝对偏移，base 是 PE 部分的长度
//! （卸载器就是靠它把「不带载荷的外壳」拷进安装目录）。

use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};

use flate2::read::DeflateDecoder;
use serde::Deserialize;

/// 尾部魔数，版本号跟着格式走：改了布局就换魔数，旧安装器会直接报「载荷缺失」。
const MAGIC: &[u8; 8] = b"RSPKPY01";
/// 魔数(8) + 索引长度(4)
const TRAILER_LEN: u64 = 12;

#[derive(Debug, Deserialize, Clone)]
pub struct Entry {
    /// 安装后的相对路径，例如 `RaySpeak.exe`、`volc/VolcEngineRTC.dll`
    pub path: String,
    /// 压缩块在安装包文件里的绝对偏移
    pub offset: u64,
    /// 压缩后大小（未压缩时等于 original）
    pub size: u64,
    /// 解压后大小
    pub original: u64,
    #[serde(default)]
    pub deflate: bool,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Index {
    /// PE 部分的长度：卸载器只拷贝前 base 个字节
    pub base: u64,
    #[serde(default)]
    pub app_version: String,
    pub entries: Vec<Entry>,
}

pub struct Payload {
    file: File,
    pub index: Index,
    pub total_original: u64,
}

impl Payload {
    /// 打开当前 exe 尾部挂载的载荷；没有挂载时返回 Ok(None)。
    pub fn open_self() -> Result<Option<Payload>, String> {
        let exe = std::env::current_exe().map_err(|e| format!("无法定位安装程序：{e}"))?;
        Self::open(&exe)
    }

    pub fn open(exe: &Path) -> Result<Option<Payload>, String> {
        let mut file = File::open(exe).map_err(|e| format!("无法打开安装程序：{e}"))?;
        let len = file.metadata().map_err(|e| e.to_string())?.len();
        if len < TRAILER_LEN {
            return Ok(None);
        }
        file.seek(SeekFrom::Start(len - TRAILER_LEN))
            .map_err(|e| e.to_string())?;
        let mut trailer = [0u8; 12];
        file.read_exact(&mut trailer).map_err(|e| e.to_string())?;
        if &trailer[..8] != MAGIC {
            return Ok(None);
        }
        let index_len = u32::from_le_bytes([trailer[8], trailer[9], trailer[10], trailer[11]]) as u64;
        if index_len == 0 || index_len + TRAILER_LEN > len {
            return Err("安装包索引损坏".to_string());
        }
        file.seek(SeekFrom::Start(len - TRAILER_LEN - index_len))
            .map_err(|e| e.to_string())?;
        let mut raw = vec![0u8; index_len as usize];
        file.read_exact(&mut raw).map_err(|e| e.to_string())?;
        let index: Index =
            serde_json::from_slice(&raw).map_err(|e| format!("安装包索引解析失败：{e}"))?;
        let total_original = index.entries.iter().map(|entry| entry.original).sum();
        Ok(Some(Payload {
            file,
            index,
            total_original,
        }))
    }

    /// 把一个条目解压到 `root` 下的对应路径；`on_progress` 收到的是本次新增的字节数。
    pub fn extract<F>(&mut self, entry: &Entry, root: &Path, mut on_progress: F) -> Result<(), String>
    where
        F: FnMut(u64),
    {
        let target = safe_join(root, &entry.path)?;
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("无法创建目录 {}：{e}", parent.display()))?;
        }
        self.file
            .seek(SeekFrom::Start(entry.offset))
            .map_err(|e| e.to_string())?;
        let mut reader = BufReader::new(self.file.try_clone().map_err(|e| e.to_string())?);
        let limited = (&mut reader).take(entry.size);
        let mut out = BufWriter::new(
            File::create(&target).map_err(|e| format!("无法写入 {}：{e}", target.display()))?,
        );
        let mut buffer = vec![0u8; 256 * 1024];
        if entry.deflate {
            let mut decoder = DeflateDecoder::new(limited);
            loop {
                let read = decoder
                    .read(&mut buffer)
                    .map_err(|e| format!("解压 {} 失败：{e}", entry.path))?;
                if read == 0 {
                    break;
                }
                out.write_all(&buffer[..read])
                    .map_err(|e| format!("写入 {} 失败：{e}", target.display()))?;
                on_progress(read as u64);
            }
        } else {
            let mut limited = limited;
            loop {
                let read = limited
                    .read(&mut buffer)
                    .map_err(|e| format!("读取 {} 失败：{e}", entry.path))?;
                if read == 0 {
                    break;
                }
                out.write_all(&buffer[..read])
                    .map_err(|e| format!("写入 {} 失败：{e}", target.display()))?;
                on_progress(read as u64);
            }
        }
        out.flush().map_err(|e| e.to_string())?;
        Ok(())
    }

    /// 拷贝不带载荷的外壳（用于生成卸载程序）。
    pub fn copy_shell(&mut self, target: &Path) -> Result<(), String> {
        self.file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
        let mut reader = BufReader::new(self.file.try_clone().map_err(|e| e.to_string())?);
        let mut limited = (&mut reader).take(self.index.base);
        let mut out = BufWriter::new(
            File::create(target)
                .map_err(|e| format!("无法写入 {}：{e}", target.display()))?,
        );
        std::io::copy(&mut limited, &mut out).map_err(|e| e.to_string())?;
        out.flush().map_err(|e| e.to_string())?;
        Ok(())
    }
}

/// 拒绝绝对路径与 `..`，避免索引被篡改后写出安装目录之外。
fn safe_join(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let mut target = root.to_path_buf();
    for part in Path::new(relative).components() {
        match part {
            Component::Normal(name) => target.push(name),
            _ => return Err(format!("安装包条目路径非法：{relative}")),
        }
    }
    Ok(target)
}
