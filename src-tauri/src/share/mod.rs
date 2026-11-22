// 屏幕共享：EasyTier 组网 + 虚拟网内自建信令 + WebRTC。
//
// 媒体与信令都不经过 TeamSpeak 服务器：共享页会按「当前 TS 频道」在本地派生一个
// EasyTier 网络，同频道的 RaySpeak 客户端加入同一虚拟网，再用虚拟网地址直接
// 交换 SDP/ICE，WebRTC 画面走 EasyTier 的 P2P 或公共节点中继。
//
// 房间密钥只在本机由服务器地址与频道派生，不落地、不返回前端，也不写入日志。

pub mod capture_math;
#[cfg(not(test))]
pub mod capture;
#[cfg(test)]
#[path = "capture_stub.rs"]
pub mod capture;
pub mod audio;
pub mod bridge;
pub mod easytier;
pub mod nodes;
pub mod signal;
pub mod stun;

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::Mutex as AsyncMutex;

use easytier::Network;
use signal::SignalMesh;
use stun::StunServer;

const SIGNAL_PORT: u16 = 47654;
const VIRTUAL_SUBNET: [u8; 3] = [10, 126, 126];

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInfo {
    pub room_id: String,
    pub network: String,
    pub peer_id: String,
    pub nickname: String,
    pub ip: String,
    pub signal_port: u16,
    /// 本次房间实际使用的主中继节点（邀请码会带上它）。
    pub node_id: String,
    pub node_label: String,
    /// 主节点 URI；自定义节点没有 id，邀请码需要用它让好友加入同一节点。
    pub node_uri: String,
    pub node_latency_ms: Option<f64>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SharePeer {
    pub peer_id: String,
    pub nickname: String,
    pub ip: String,
    pub connected: bool,
    pub latency_ms: Option<f64>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct NetworkStatus {
    pub phase: String,
    pub info: Option<NetworkInfo>,
    pub error: Option<String>,
}

pub struct ShareManager {
    app: AppHandle,
    info: Mutex<Option<NetworkInfo>>,
    network: Mutex<Option<Network>>,
    signal: Mutex<Option<SignalMesh>>,
    stun: Mutex<Option<StunServer>>,
    capture: Mutex<Option<Arc<capture::CaptureSession>>>,
    audio: Mutex<Option<Arc<audio::AudioSession>>>,
    start_guard: AsyncMutex<()>,
    capture_guard: AsyncMutex<()>,
    /// 递增用于取消进行中的启动流程：停止网络时旧启动必须自行回滚。
    generation: AtomicU64,
    capture_generation: AtomicU64,
    /// 采集会话是否由房间窗口的桥接插件启动（窗口销毁时只回收这类会话）。
    bridge_capture: AtomicBool,
    bridge_audio: AtomicBool,
}

impl ShareManager {
    pub fn new(app: AppHandle) -> Self {
        Self {
            app,
            info: Mutex::new(None),
            network: Mutex::new(None),
            signal: Mutex::new(None),
            stun: Mutex::new(None),
            capture: Mutex::new(None),
            audio: Mutex::new(None),
            start_guard: AsyncMutex::new(()),
            capture_guard: AsyncMutex::new(()),
            generation: AtomicU64::new(0),
            capture_generation: AtomicU64::new(0),
            bridge_capture: AtomicBool::new(false),
            bridge_audio: AtomicBool::new(false),
        }
    }

    fn emit_status(&self, phase: &str, info: Option<NetworkInfo>, error: Option<String>) {
        let _ = self.app.emit(
            "ts://share-status",
            NetworkStatus {
                phase: phase.to_string(),
                info,
                error,
            },
        );
    }

    pub async fn start_capture(
        &self,
        source_id: &str,
        resolution: u32,
        frame_rate: u32,
    ) -> Result<capture::CaptureInfo, String> {
        self.start_capture_owned(source_id, resolution, frame_rate, false)
            .await
    }

    pub async fn start_capture_bridge(
        &self,
        source_id: &str,
        resolution: u32,
        frame_rate: u32,
    ) -> Result<capture::CaptureInfo, String> {
        self.start_capture_owned(source_id, resolution, frame_rate, true)
            .await
    }

    async fn start_capture_owned(
        &self,
        source_id: &str,
        resolution: u32,
        frame_rate: u32,
        bridge: bool,
    ) -> Result<capture::CaptureInfo, String> {
        let _start = self.capture_guard.lock().await;
        if self.capture.lock().unwrap().is_some() {
            return Err("已有进行中的屏幕采集".into());
        }
        let generation = self.capture_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let session = capture::CaptureSession::start(
            Some(self.app.clone()),
            source_id,
            resolution,
            frame_rate,
        )
        .await?;
        if self.capture_generation.load(Ordering::SeqCst) != generation {
            session.stop().await;
            return Err("屏幕采集启动已取消".into());
        }
        let info = session.info();
        *self.capture.lock().unwrap() = Some(Arc::new(session));
        self.bridge_capture.store(bridge, Ordering::SeqCst);
        Ok(info)
    }

    pub async fn capture_frame(&self, id: &str) -> Result<tauri::ipc::Response, String> {
        let session = {
            let guard = self.capture.lock().unwrap();
            match guard.as_ref() {
                Some(session) if session.id() == id => session.clone(),
                _ => return Err("屏幕采集已停止".into()),
            }
        };
        let bytes = session.take_frame().await?;
        Ok(tauri::ipc::Response::new(bytes))
    }

    pub fn capture_stats(&self, id: &str) -> Option<capture::CaptureStats> {
        let session = self.capture.lock().unwrap().clone()?;
        (session.id() == id).then(|| session.stats())
    }

    pub async fn stop_capture(&self, id: &str) -> Result<(), String> {
        self.capture_generation.fetch_add(1, Ordering::SeqCst);
        let session = {
            let mut guard = self.capture.lock().unwrap();
            match guard.as_ref() {
                Some(session) if session.id() == id => guard.take(),
                _ => None,
            }
        };
        if session.is_some() {
            self.bridge_capture.store(false, Ordering::SeqCst);
        }
        if let Some(session) = session {
            session.stop().await;
        }
        Ok(())
    }

    pub async fn start_audio(&self) -> Result<audio::AudioInfo, String> {
        self.start_audio_owned(false).await
    }

    pub async fn start_audio_bridge(&self) -> Result<audio::AudioInfo, String> {
        self.start_audio_owned(true).await
    }

    async fn start_audio_owned(&self, bridge: bool) -> Result<audio::AudioInfo, String> {
        if self.audio.lock().unwrap().is_some() {
            return Err("系统音频已在采集".into());
        }
        let session = audio::AudioSession::start().await?;
        let info = session.info();
        if self.audio.lock().unwrap().is_some() {
            session.stop().await;
            return Err("系统音频已在采集".into());
        }
        *self.audio.lock().unwrap() = Some(Arc::new(session));
        self.bridge_audio.store(bridge, Ordering::SeqCst);
        Ok(info)
    }

    pub fn read_audio(&self, max_frames: u32) -> Result<tauri::ipc::Response, String> {
        let session = self
            .audio
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| "系统音频未启动".to_string())?;
        let frames = (max_frames as usize).clamp(1, 9_600);
        Ok(tauri::ipc::Response::new(session.read(frames)))
    }

    pub async fn stop_audio(&self) -> Result<(), String> {
        let session = self.audio.lock().unwrap().take();
        self.bridge_audio.store(false, Ordering::SeqCst);
        if let Some(session) = session {
            session.stop().await;
        }
        Ok(())
    }

    /// Reclaims only sessions started by the room bridge; a separate EasyTier
    /// share in the main window keeps running when the room window closes.
    pub fn stop_bridge_sessions(&self) {
        if self.bridge_capture.swap(false, Ordering::SeqCst) {
            if let Some(session) = self.capture.lock().unwrap().take() {
                tauri::async_runtime::spawn(async move { session.stop().await; });
            }
        }
        if self.bridge_audio.swap(false, Ordering::SeqCst) {
            if let Some(session) = self.audio.lock().unwrap().take() {
                tauri::async_runtime::spawn(async move { session.stop().await; });
            }
        }
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Derives the EasyTier network and secret from the TS server + channel id.
/// The server address never leaves this process; only the resulting hash is used.
fn derive_room(channel_id: u64, pin: &str) -> (String, String, String) {
    let mut room = Sha256::new();
    room.update(b"rayspeak-screen-share-v1");
    room.update(crate::SERVER_ADDR.as_bytes());
    room.update(channel_id.to_le_bytes());
    let room_id = hex(&room.finalize()[..16]);

    let mut secret = Sha256::new();
    secret.update(b"rayspeak-screen-share-secret-v1");
    secret.update(room_id.as_bytes());
    secret.update(pin.trim().as_bytes());
    let secret = hex(&secret.finalize());

    (format!("rayspeak-{}", &room_id[..12]), room_id, secret)
}

fn random_peer_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..8].to_string()
}

fn random_ip(peer_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(peer_id.as_bytes());
    hasher.update(uuid::Uuid::new_v4().as_bytes());
    let digest = hasher.finalize();
    format!(
        "{}.{}.{}.{}",
        VIRTUAL_SUBNET[0],
        VIRTUAL_SUBNET[1],
        VIRTUAL_SUBNET[2],
        2 + (digest[0] as u16 % 253) as u8
    )
}

fn random_port(range: std::ops::Range<u16>) -> u16 {
    let span = (range.end - range.start) as u32;
    let seed = uuid::Uuid::new_v4().as_u128() as u32;
    range.start + (seed % span) as u16
}

fn sanitize_nickname(value: &str) -> String {
    let trimmed: String = value
        .chars()
        .filter(|ch| !ch.is_control())
        .take(32)
        .collect();
    let trimmed = trimmed.trim();
    if trimmed.is_empty() {
        "RaySpeak".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Piik 房间地址：只允许普通 http(s)，拒绝内嵌凭据，避免把任意 scheme
/// （file://、tauri://）交给 WebView。
pub fn validate_room_url(raw: &str) -> Result<tauri::Url, String> {
    let url = tauri::Url::parse(raw.trim()).map_err(|_| "共享房间地址无效".to_string())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("共享房间地址必须是 http(s) 链接".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("共享房间地址不能包含账号密码".into());
    }
    Ok(url)
}

/// Exact browser origin (`scheme://host[:port]`) of a validated room URL.
pub fn room_origin(url: &tauri::Url) -> String {
    url.origin().ascii_serialization()
}

/// Window labels are origin-scoped so changing the configured Piik site does
/// not try to recreate a label that Tauri is still tearing down.
pub fn room_window_label(origin: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(origin.as_bytes());
    let digest = hasher.finalize();
    format!("piik-share-{}", hex(&digest[..4]))
}

/// Native capture bridge script, bound to the configured room origin.
pub fn room_bridge_script(origin: &str) -> String {
    let origin_json = serde_json::to_string(origin).unwrap_or_else(|_| "\"\"".to_string());
    include_str!("piik_bridge.js").replace("__RAYS_ORIGIN_JSON__", &origin_json)
}

/// Grants the room window access to capture commands only, and only from this
/// origin. App commands stay ACL-gated for remote pages, so nothing else leaks.
pub fn grant_room_bridge(
    app: &tauri::AppHandle,
    origin: &str,
    window_label: &str,
) -> Result<(), String> {
    use tauri::ipc::CapabilityBuilder;

    let mut hasher = Sha256::new();
    hasher.update(origin.as_bytes());
    let digest = hasher.finalize();
    let identifier = format!("rayspeak-share-bridge-{}", hex(&digest[..6]));
    let capability = CapabilityBuilder::new(identifier)
        .remote(format!("{origin}/*"))
        .local(false)
        .window(window_label.to_string())
        .permission("rayshare:default");
    let result = app.add_capability(capability);
    #[cfg(debug_assertions)]
    if let Err(error) = &result {
        eprintln!("share bridge capability failed: {error}");
    }
    match result {
        Ok(()) => Ok(()),
        Err(error) if error.to_string().contains("already exists") => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub async fn share_network_start(
    app: AppHandle,
    state: State<'_, Arc<ShareManager>>,
    channel_id: u64,
    nickname: String,
    pin: Option<String>,
    node: Option<String>,
    peers: Option<Vec<String>>,
    options: Option<easytier::NetworkOptions>,
) -> Result<NetworkInfo, String> {
    let options = options.unwrap_or_default();
    let _start = state.start_guard.lock().await;
    if state.network.lock().unwrap().is_some() {
        return Err("屏幕共享网络已在运行".into());
    }
    let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
    let cancelled = || state.generation.load(Ordering::SeqCst) != generation;

    let nickname = sanitize_nickname(&nickname);
    let (network_name, room_id, secret) = derive_room(channel_id, pin.as_deref().unwrap_or(""));
    let peer_id = random_peer_id();
    let ip = random_ip(&peer_id);
    let signal_port = SIGNAL_PORT;

    state.emit_status("starting", None, None);

    // 启动阶段不再联网测速（页面里由用户手动测速并提供可达节点顺序），
    // 这样点击「开启共享网络」会立即进入 UAC，而不是先等几秒 TCP 探测。
    let peers = nodes::collect_peers(node.as_deref(), peers.as_deref().unwrap_or(&[]), options.multi_relay());
    if peers.is_empty() {
        state.emit_status("offline", None, Some("没有可用的中继节点".into()));
        return Err("没有可用的中继节点".into());
    }
    if cancelled() {
        state.emit_status("offline", None, Some("屏幕共享网络启动已取消".into()));
        return Err("屏幕共享网络启动已取消".into());
    }
    let primary = peers[0].clone();
    let (node_id, node_label) = nodes::describe_uri(&primary);
    // 启动不再测速，延迟由前端用上次手动测速的结果显示。
    let node_uri = primary;
    let node_latency_ms = None;

    let network = match Network::start(
        app.clone(),
        &network_name,
        &secret,
        &peer_id,
        &ip,
        &peers,
        &options,
    )
    .await
    {
        Ok(network) => network,
        Err(error) => {
            state.emit_status("offline", None, Some(error.clone()));
            return Err(error);
        }
    };
    if cancelled() {
        network.stop().await;
        state.emit_status("offline", None, Some("屏幕共享网络启动已取消".into()));
        return Err("屏幕共享网络启动已取消".into());
    }

    let stun = match StunServer::start(&ip).await {
        Ok(server) => server,
        Err(error) => {
            let _ = network.stop().await;
            state.emit_status("offline", None, Some(error.clone()));
            return Err(error);
        }
    };
    if cancelled() {
        stun.stop().await;
        network.stop().await;
        state.emit_status("offline", None, Some("屏幕共享网络启动已取消".into()));
        return Err("屏幕共享网络启动已取消".into());
    }

    let info = NetworkInfo {
        room_id,
        network: network_name,
        peer_id: peer_id.clone(),
        nickname: nickname.clone(),
        ip: ip.clone(),
        signal_port,
        node_id,
        node_label,
        node_uri,
        node_latency_ms,
    };

    let mesh = match SignalMesh::start(
        app.clone(),
        network.cli_path(),
        network.rpc_port(),
        info.clone(),
    )
    .await
    {
        Ok(mesh) => mesh,
        Err(error) => {
            stun.stop().await;
            network.stop().await;
            state.emit_status("offline", None, Some(error.clone()));
            return Err(error);
        }
    };
    if cancelled() {
        mesh.stop().await;
        stun.stop().await;
        network.stop().await;
        state.emit_status("offline", None, Some("屏幕共享网络启动已取消".into()));
        return Err("屏幕共享网络启动已取消".into());
    }

    *state.network.lock().unwrap() = Some(network);
    *state.stun.lock().unwrap() = Some(stun);
    *state.signal.lock().unwrap() = Some(mesh);
    *state.info.lock().unwrap() = Some(info.clone());
    state.emit_status("online", Some(info.clone()), None);
    Ok(info)
}

#[tauri::command]
pub async fn share_network_stop(state: State<'_, Arc<ShareManager>>) -> Result<(), String> {
    stop_everything(state.inner()).await;
    Ok(())
}

async fn stop_everything(state: &ShareManager) {
    // 先作废进行中的启动/采集，再关闭已经建立的部分。
    state.generation.fetch_add(1, Ordering::SeqCst);
    state.capture_generation.fetch_add(1, Ordering::SeqCst);
    let mesh = state.signal.lock().unwrap().take();
    let stun = state.stun.lock().unwrap().take();
    let capture = state.capture.lock().unwrap().take();
    let network = state.network.lock().unwrap().take();
    *state.info.lock().unwrap() = None;

    if let Some(mesh) = mesh {
        mesh.stop().await;
    }
    if let Some(stun) = stun {
        stun.stop().await;
    }
    if let Some(capture) = capture {
        capture.stop().await;
    }
    if let Some(network) = network {
        network.stop().await;
    }
    state.emit_status("offline", None, None);
}

#[tauri::command]
pub fn share_network_status(state: State<'_, Arc<ShareManager>>) -> Option<NetworkStatus> {
    let info = state.info.lock().unwrap().clone();
    info.map(|info| NetworkStatus {
        phase: "online".into(),
        info: Some(info),
        error: None,
    })
}

/// 共享前测速：并发探测所有内置公共节点，返回可达性与延迟。
#[tauri::command]
pub fn share_node_options() -> Vec<nodes::NodeOption> {
    nodes::catalog_options()
}

#[tauri::command]
pub async fn share_probe_nodes(custom: Option<Vec<String>>) -> Vec<nodes::NodeProbe> {
    nodes::probe_catalog(custom.as_deref().unwrap_or(&[])).await
}

#[tauri::command]
pub async fn share_probe_node(target: String) -> Option<nodes::NodeProbe> {
    nodes::probe_target(&target).await
}

/// 最近已脱敏的 EasyTier 日志，供页面诊断面板展示。
#[tauri::command]
pub fn share_network_logs(state: State<'_, Arc<ShareManager>>) -> Vec<String> {
    state
        .network
        .lock()
        .unwrap()
        .as_ref()
        .map(|network| network.recent_logs())
        .unwrap_or_default()
}

#[tauri::command]
pub fn share_peers(state: State<'_, Arc<ShareManager>>) -> Vec<SharePeer> {
    state
        .signal
        .lock()
        .unwrap()
        .as_ref()
        .map(|mesh| mesh.peers_snapshot())
        .unwrap_or_default()
}

#[tauri::command]
pub async fn share_send_signal(
    state: State<'_, Arc<ShareManager>>,
    to: String,
    message: String,
) -> Result<(), String> {
    let mesh = {
        let guard = state.signal.lock().unwrap();
        guard.as_ref().map(|mesh| mesh.clone())
    };
    match mesh {
        Some(mesh) => mesh.send(&to, &message).await,
        None => Err("屏幕共享网络尚未连接".into()),
    }
}

#[tauri::command]
pub async fn share_connect_peer(
    state: State<'_, Arc<ShareManager>>,
    ip: String,
) -> Result<(), String> {
    let mesh = {
        let guard = state.signal.lock().unwrap();
        guard.as_ref().map(|mesh| mesh.clone())
    };
    match mesh {
        Some(mesh) => mesh.connect_ip(&ip).await,
        None => Err("屏幕共享网络尚未连接".into()),
    }
}

/// Local STUN keeps Chromium's ICE socket on the EasyTier interface. Without it
/// host candidates are mDNS-obfuscated and the peer cannot route to them.
#[tauri::command]
pub fn share_ice_servers(state: State<'_, Arc<ShareManager>>) -> Vec<String> {
    state
        .stun
        .lock()
        .unwrap()
        .as_ref()
        .map(|stun| vec![stun.url()])
        .unwrap_or_default()
}

#[tauri::command]
pub async fn share_capture_sources() -> Result<Vec<capture::CaptureSource>, String> {
    capture::sources()
}

#[tauri::command]
pub async fn share_capture_start(
    state: State<'_, Arc<ShareManager>>,
    source_id: String,
    resolution: u32,
    frame_rate: u32,
) -> Result<capture::CaptureInfo, String> {
    state
        .inner()
        .start_capture(&source_id, resolution, frame_rate)
        .await
}

#[tauri::command]
pub async fn share_capture_frame(
    state: State<'_, Arc<ShareManager>>,
    id: String,
) -> Result<tauri::ipc::Response, String> {
    state.inner().capture_frame(&id).await
}

#[tauri::command]
pub fn share_capture_stats(
    state: State<'_, Arc<ShareManager>>,
    id: String,
) -> Option<capture::CaptureStats> {
    state.inner().capture_stats(&id)
}

#[tauri::command]
pub async fn share_audio_start(
    state: State<'_, Arc<ShareManager>>,
) -> Result<audio::AudioInfo, String> {
    state.inner().start_audio().await
}

#[tauri::command]
pub fn share_audio_read(
    state: State<'_, Arc<ShareManager>>,
    max_frames: u32,
) -> Result<tauri::ipc::Response, String> {
    state.inner().read_audio(max_frames)
}

#[tauri::command]
pub async fn share_audio_stop(state: State<'_, Arc<ShareManager>>) -> Result<(), String> {
    state.inner().stop_audio().await
}

#[tauri::command]
pub async fn share_capture_stop(
    state: State<'_, Arc<ShareManager>>,
    id: String,
) -> Result<(), String> {
    state.inner().stop_capture(&id).await
}

pub fn setup(app: &tauri::App) {
    let share = Arc::new(ShareManager::new(app.handle().clone()));
    app.manage(share);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn room_derivation_is_stable_and_channel_scoped() {
        let a = derive_room(7, "");
        let b = derive_room(7, "");
        let c = derive_room(8, "");
        assert_eq!(a.0, b.0);
        assert_eq!(a.2, b.2);
        assert_ne!(a.0, c.0);
        assert!(a.0.starts_with("rayspeak-"));
        assert_eq!(a.1.len(), 32);
    }

    #[test]
    fn room_window_labels_are_origin_scoped_and_stable() {
        let a = room_window_label("https://share.example.com");
        let b = room_window_label("https://share.example.com");
        let c = room_window_label("http://127.0.0.1:8787");
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_eq!(a.len(), "piik-share-".len() + 8);
    }

    #[test]
    fn room_origin_keeps_non_default_ports_and_drops_paths() {
        let remote = tauri::Url::parse("https://share.example.com:443/r/1234#v=x").unwrap();
        assert_eq!(room_origin(&remote), "https://share.example.com");
        let local = tauri::Url::parse("http://127.0.0.1:8787/").unwrap();
        assert_eq!(room_origin(&local), "http://127.0.0.1:8787");
    }

    #[test]
    fn pin_changes_the_network_secret() {
        assert_ne!(derive_room(3, "").2, derive_room(3, "1234").2);
        assert_eq!(derive_room(3, "").0, derive_room(3, "1234").0);
    }

    #[test]
    fn virtual_ip_stays_inside_the_subnet() {
        for _ in 0..64 {
            let ip = random_ip(&random_peer_id());
            let parts: Vec<u8> = ip.split('.').map(|p| p.parse().unwrap()).collect();
            assert_eq!(&parts[..3], &VIRTUAL_SUBNET);
            assert!(parts[3] >= 2);
        }
    }

    #[test]
    fn room_url_must_be_http_without_credentials() {
        assert!(validate_room_url("https://share.example.com/r/1234").is_ok());
        assert!(validate_room_url("  http://192.168.1.9:8787  ").is_ok());
        assert!(validate_room_url("file:///C:/secret").is_err());
        assert!(validate_room_url("tauri://localhost").is_err());
        assert!(validate_room_url("https://user:pass@share.example.com").is_err());
        assert!(validate_room_url("javascript:alert(1)").is_err());
    }

    #[test]
    fn nicknames_are_trimmed_and_bounded() {
        assert_eq!(sanitize_nickname("   "), "RaySpeak");
        assert_eq!(sanitize_nickname("  Alice\n "), "Alice");
        assert_eq!(sanitize_nickname(&"x".repeat(64)).len(), 32);
    }
}
