//! 屏幕共享的信令服务（对齐 piik 的「应用自带服务端」形态）。
//!
//! piik 的 `cmd/piik-app` 把房间服务端和 Web 界面打在一个程序里：房主打开应用就已经
//! 有了服务端，观众用邀请码连上来。这里照同样的分工实现：
//!
//! - **房主**：在本机起一个 WebSocket 服务端（默认端口 7980），房间名来自邀请码；
//!   房主自己也是房间里的一个成员（走进程内通道，不绕 localhost）。
//! - **观众**：直连房主的 `ws://<地址>:<端口>`；跨网络时把 `url` 指向自建中继
//!   （`server/share-relay/server.mjs`），线协议完全一样。
//! - 服务端只做两件事：维护成员表 + 原样转发 SDP/ICE 字符串。
//!
//! 为什么不再走 TeamSpeak 文本消息：那条通道有长度上限和「N 条 / M 秒」的泛洪保护，
//! 超额消息会被**静默丢弃**，而 `sendtextmessage` 不等回执，本机完全看不出来。一条
//! 几 KB 的 SDP 必须切片，任意一片丢了整条就永远拼不齐——屏幕共享卡在「正在连接
//! 共享者」就是这么来的。WebSocket 没有这些限制：一条 offer 就是一个帧。
//!
//! 信令负载保持不透明（`data: string`）：服务端不解析 SDP，媒体侧换实现
//! （P2P / SFU）不需要动服务端。

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

use super::error;

/// 默认端口。房主模式下监听这个端口；被占用时可在设置里改。
pub const DEFAULT_PORT: u16 = 7980;
/// 一个房间最多 1 个房主 + 20 个观众（与 piik 的上限一致）。
const MAX_VIEWERS: usize = 20;
const MAX_FRAME_BYTES: usize = 256 * 1024;

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Host,
    Viewer,
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PeerView {
    pub id: String,
    pub name: String,
    pub role: String,
    pub me: bool,
}

/// 前端看到的状态。
/// `phase`：`off` 未启动 / `listening` 房主已开端口 / `joining` 观众正在连 /
/// `ready` 已进房间 / `error` 失败。
#[derive(Clone, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SignalStatus {
    /// 本机是否就是服务端（本机监听端口）。决定 `share_signal_send` 走哪条路：
    /// 本机服务端直接路由，远端成员写自己的 WebSocket。
    pub local_server: bool,
    pub role: String,
    pub phase: String,
    pub room: String,
    pub self_id: String,
    pub host_id: String,
    pub peers: Vec<PeerView>,
    /// 房主：本机可达地址；观众：对端地址
    pub url: String,
    pub port: u16,
    pub lan_ip: String,
    pub error: Option<String>,
}

impl Default for SignalStatus {
    fn default() -> Self {
        Self {
            local_server: false,
            role: "viewer".into(),
            phase: "off".into(),
            room: String::new(),
            self_id: String::new(),
            host_id: String::new(),
            peers: Vec::new(),
            url: String::new(),
            port: DEFAULT_PORT,
            lan_ip: String::new(),
            error: None,
        }
    }
}

/// 一个成员的出口：本机成员直接进事件流，远端成员写进它的 WebSocket。
#[derive(Clone)]
enum Sink {
    Local,
    Remote(mpsc::UnboundedSender<Message>),
}

struct Peer {
    name: String,
    role: Role,
    sink: Sink,
}

struct Room {
    pin: String,
    host: Option<String>,
    peers: HashMap<String, Peer>,
}

struct Inner {
    status: SignalStatus,
    /// 房间表：房主模式下是权威数据；观众模式下不用（远端维护）。
    rooms: Arc<Mutex<HashMap<String, Room>>>,
    /// 停止信号：停掉监听/连接任务。
    stop: Option<oneshot::Sender<()>>,
    /// 观众模式的出站通道（连到别人的服务端）。
    outbound: Option<mpsc::UnboundedSender<String>>,
}

pub struct SignalServer {
    app: AppHandle,
    inner: Mutex<Inner>,
    gen: Arc<AtomicU64>,
}

impl SignalServer {
    pub fn new(app: AppHandle) -> Self {
        Self {
            app,
            inner: Mutex::new(Inner {
                status: SignalStatus::default(),
                rooms: Arc::new(Mutex::new(HashMap::new())),
                stop: None,
                outbound: None,
            }),
            gen: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn status(&self) -> SignalStatus {
        self.inner.lock().unwrap().status.clone()
    }

    fn patch<F: FnOnce(&mut SignalStatus)>(&self, edit: F) {
        let status = {
            let mut inner = self.inner.lock().unwrap();
            edit(&mut inner.status);
            inner.status.clone()
        };
        let _ = self.app.emit("ts://share-signal-state", status);
    }

    fn log(&self, line: impl Into<String>) {
        // 日志缓冲只有一个所有者（ShareManager）：「连接诊断」面板读的就是它。
        if let Some(share) = self.app.try_state::<Arc<super::ShareManager>>() {
            share.log(line);
        } else {
            let _ = self.app.emit("ts://share-log", line.into());
        }
    }
}

// ---------------- 线协议 ----------------

#[derive(Deserialize, Debug)]
#[serde(tag = "op", rename_all = "lowercase")]
enum ClientOp {
    Join {
        room: String,
        role: Role,
        name: String,
        #[serde(default)]
        pin: String,
    },
    Signal {
        #[serde(default)]
        to: String,
        data: String,
    },
    Ping,
    Pong,
    Leave,
}

#[derive(Serialize, Debug, Clone)]
#[serde(tag = "op", rename_all = "lowercase")]
enum ServerOp {
    Welcome {
        #[serde(rename = "self")]
        me: String,
        host: String,
        peers: Vec<PeerView>,
    },
    Roster {
        peers: Vec<PeerView>,
    },
    Signal {
        from: String,
        data: String,
    },
    Pong,
    Error {
        code: String,
        message: String,
    },
}

impl ServerOp {
    fn text(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }
}

fn short_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..8].to_string()
}

fn roster_of(room: &Room, me: &str) -> Vec<PeerView> {
    let mut list: Vec<PeerView> = room
        .peers
        .iter()
        .map(|(id, peer)| PeerView {
            id: id.clone(),
            name: peer.name.clone(),
            role: match peer.role {
                Role::Host => "host".into(),
                Role::Viewer => "viewer".into(),
            },
            me: id == me,
        })
        .collect();
    // 房主排第一，其余按名字：界面顺序必须稳定，否则每次成员变化都会跳。
    list.sort_by_key(|item| (item.role != "host", item.name.to_lowercase(), item.id.clone()));
    list
}

/// 房间内广播（`to` 为空）或单播。本机成员走事件流，远端成员写 WebSocket。
fn deliver(
    app: &AppHandle,
    rooms: &Arc<Mutex<HashMap<String, Room>>>,
    room_code: &str,
    from: &str,
    to: &str,
    data: &str,
) {
    let frame = ServerOp::Signal { from: from.to_string(), data: data.to_string() }.text();
    // 先把目标收集出来再发：emit 会同步回调前端，若还持着 rooms 锁，
    // 前端一个回信（share_signal_send）就会在同一个 std::Mutex 上自锁。
    let targets: Vec<Sink> = {
        let guards = rooms.lock().unwrap();
        let Some(room) = guards.get(room_code) else { return };
        room.peers
            .iter()
            .filter(|(id, _)| id.as_str() != from)
            .filter(|(id, _)| to.is_empty() || to == "*" || to == id.as_str())
            .map(|(_, peer)| peer.sink.clone())
            .collect()
    };
    for sink in targets {
        match sink {
            Sink::Local => {
                let _ = app.emit(
                    "ts://share-signal",
                    serde_json::json!({ "from": from, "data": data }),
                );
            }
            Sink::Remote(sender) => {
                let _ = sender.send(Message::Text(frame.clone().into()));
            }
        }
    }
}

/// 成员表变了：本机成员发事件让前端合并，远端成员收 `roster` 帧。
fn push_roster(app: &AppHandle, rooms: &Arc<Mutex<HashMap<String, Room>>>, room_code: &str) {
    // 每个人的 roster 里 `me` 标记不同，所以要分别生成；同样在锁外发送。
    let frames: Vec<(Sink, Vec<PeerView>)> = {
        let guards = rooms.lock().unwrap();
        let Some(entry) = guards.get(room_code) else { return };
        entry
            .peers
            .iter()
            .map(|(id, peer)| (peer.sink.clone(), roster_of(entry, id)))
            .collect()
    };
    for (sink, list) in frames {
        match sink {
            Sink::Local => {
                let _ = app.emit("ts://share-session-roster", list);
            }
            Sink::Remote(sender) => {
                let _ = sender.send(Message::Text(ServerOp::Roster { peers: list }.text().into()));
            }
        }
    }
}

// ---------------- 房主：进程内服务端 ----------------

#[tauri::command]
pub async fn share_signal_start(
    state: State<'_, Arc<SignalServer>>,
    role: Role,
    room: String,
    name: String,
    pin: Option<String>,
    url: Option<String>,
    port: Option<u16>,
) -> Result<SignalStatus, String> {
    let room = sanitize_room(&room)?;
    let name = sanitize_name(&name);
    let pin: String = pin
        .unwrap_or_default()
        .trim()
        .chars()
        .take(32)
        .collect();

    // 先停掉旧的（含旧端口），再按新参数起来。
    let _ = stop_inner(state.inner().clone());
    let my_gen = state.gen.fetch_add(1, Ordering::SeqCst) + 1;
    let server = Arc::clone(state.inner());
    let me = short_id();

    // 远端地址：观众一定是远端；房主在「自建中继 / 自部署服务端」时也是远端，
    // 只有没人给地址时才是本机自带服务端。这三种情况的线协议完全一样。
    let remote = url
        .unwrap_or_default()
        .trim()
        .to_string();
    let remote = if remote.is_empty() { None } else { Some(remote) };

    if let Some(target) = remote {
        if !(target.starts_with("ws://") || target.starts_with("wss://")) {
            return Err(error::server("bad-url", "需要一个 ws:// 或 wss:// 地址"));
        }
        server.patch(|status| {
            *status = SignalStatus {
                local_server: false,
                role: if role == Role::Host { "host".into() } else { "viewer".into() },
                phase: "joining".into(),
                room: room.clone(),
                self_id: me.clone(),
                host_id: String::new(),
                peers: Vec::new(),
                url: target.clone(),
                port: 0,
                lan_ip: String::new(),
                error: None,
            };
        });
        let (tx, rx) = mpsc::unbounded_channel::<String>();
        {
            let mut guard = server.inner.lock().unwrap();
            guard.outbound = Some(tx);
        }
        spawn_remote(server.clone(), my_gen, me.clone(), name, room, pin, target, rx, role);
        return Ok(server.status());
    }

    if role == Role::Viewer {
        return Err(error::server("bad-url", "观众需要一个 ws:// 或 wss:// 地址"));
    }

    let port = port.unwrap_or(DEFAULT_PORT);
    // 端口被上一次的监听占着时先等一下：`stop_inner` 已经通知旧任务退出，
    // 但 listener 的 drop 是异步的，抢在它前面 bind 会拿到 EADDRINUSE。
    let mut listener = None;
    let mut last_error = String::new();
    for _ in 0..6 {
        match TcpListener::bind(("0.0.0.0", port)).await {
            Ok(bound) => {
                listener = Some(bound);
                break;
            }
            Err(e) => {
                last_error = e.to_string();
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            }
        }
    }
    let Some(listener) = listener else {
        return Err(error::server("listen-failed", format!("端口 {port} 无法监听：{last_error}")));
    };
    let lan = lan_ip();
    let (stop_tx, stop_rx) = oneshot::channel();
    {
        let guard = server.inner.lock().unwrap();
        guard.rooms.lock().unwrap().insert(
            room.clone(),
            Room {
                pin,
                host: Some(me.clone()),
                peers: HashMap::from([(
                    me.clone(),
                    Peer { name: name.clone(), role: Role::Host, sink: Sink::Local },
                )]),
            },
        );
    }
    {
        let mut guard = server.inner.lock().unwrap();
        guard.stop = Some(stop_tx);
    }
    server.patch(|status| {
        *status = SignalStatus {
            local_server: true,
            role: "host".into(),
            phase: "listening".into(),
            room: room.clone(),
            self_id: me.clone(),
            host_id: me.clone(),
            peers: vec![PeerView {
                id: me.clone(),
                name: name.clone(),
                role: "host".into(),
                me: true,
            }],
            url: format!("ws://{lan}:{port}"),
            port,
            lan_ip: lan.clone(),
            error: None,
        };
    });
    let rooms = server.inner.lock().unwrap().rooms.clone();
    let app = server.app.clone();
    let gen = server.gen.clone();
    let code = room.clone();
    tauri::async_runtime::spawn(accept_loop(listener, stop_rx, rooms, code, app, gen, my_gen));
    server.log(format!("信令服务已启动：ws://{lan}:{port}，房间 {room}"));
    Ok(server.status())
}

fn sanitize_room(room: &str) -> Result<String, String> {
    let trimmed: String = room
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(32)
        .collect();
    if trimmed.is_empty() {
        return Err(error::server("bad-room", "房间号不能为空"));
    }
    Ok(trimmed)
}

fn sanitize_name(name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        "未命名".to_string()
    } else {
        trimmed.chars().take(24).collect()
    }
}

async fn accept_loop(
    listener: TcpListener,
    mut stop: oneshot::Receiver<()>,
    rooms: Arc<Mutex<HashMap<String, Room>>>,
    room_code: String,
    app: AppHandle,
    gen: Arc<AtomicU64>,
    my_gen: u64,
) {
    loop {
        if gen.load(Ordering::SeqCst) != my_gen {
            return;
        }
        // 必须能被 stop 打断：否则 listener 一直活着，端口不释放，
        // 下一次「重开房间」就必然 EADDRINUSE（这是之前完全用不了的直接原因）。
        let accepted = tokio::select! {
            _ = &mut stop => return,
            result = listener.accept() => result,
        };
        let Ok((stream, addr)) = accepted else { return };
        let rooms = rooms.clone();
        let code = room_code.clone();
        let app = app.clone();
        let gen = gen.clone();
        tauri::async_runtime::spawn(async move {
            serve_peer(stream, addr, rooms, code, app, gen, my_gen).await;
        });
    }
}

/// 一个远端连接：join → 转发 → 断开时清理成员并广播新成员表。
async fn serve_peer(
    stream: TcpStream,
    addr: SocketAddr,
    rooms: Arc<Mutex<HashMap<String, Room>>>,
    room_code: String,
    app: AppHandle,
    gen: Arc<AtomicU64>,
    my_gen: u64,
) {
    let Ok(ws) = tokio_tungstenite::accept_async(stream).await else { return };
    let (mut writer, mut reader) = ws.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
    let writer_task = tauri::async_runtime::spawn(async move {
        while let Some(message) = rx.recv().await {
            if writer.send(message).await.is_err() {
                break;
            }
        }
    });

    let peer_id = short_id();
    let mut joined = false;

    while let Some(Ok(message)) = reader.next().await {
        if gen.load(Ordering::SeqCst) != my_gen {
            break;
        }
        let text = match message {
            Message::Text(text) => text.to_string(),
            Message::Binary(bytes) => String::from_utf8_lossy(&bytes).to_string(),
            Message::Close(_) => break,
            Message::Ping(payload) => {
                let _ = tx.send(Message::Pong(payload));
                continue;
            }
            _ => continue,
        };
        if text.len() > MAX_FRAME_BYTES {
            let _ = tx.send(Message::Text(
                ServerOp::Error { code: "frame-too-large".into(), message: "信令超过 256 KB".into() }
                    .text()
                    .into(),
            ));
            continue;
        }
        let Ok(op) = serde_json::from_str::<ClientOp>(&text) else {
            let _ = tx.send(Message::Text(
                ServerOp::Error { code: "bad-frame".into(), message: "无法解析的信令".into() }
                    .text()
                    .into(),
            ));
            continue;
        };
        match op {
            ClientOp::Ping => {
                let _ = tx.send(Message::Text(ServerOp::Pong.text().into()));
            }
            ClientOp::Pong => {}
            ClientOp::Leave => break,
            ClientOp::Join { room, role, name, pin } => {
                if joined {
                    continue;
                }
                if room != room_code {
                    let _ = tx.send(Message::Text(
                        ServerOp::Error { code: "room/unknown".into(), message: "这个服务端没有这个房间".into() }
                            .text()
                            .into(),
                    ));
                    break;
                }
                let refusal = {
                    let mut guards = rooms.lock().unwrap();
                    let Some(entry) = guards.get_mut(&room_code) else { break };
                    if role == Role::Host {
                        Some(("room/host-exists", "房间里已经有房主"))
                    } else if !entry.pin.is_empty() && entry.pin != pin {
                        Some(("room/pin", "房间口令不正确"))
                    } else if entry.host.is_none() {
                        Some(("room/closed", "共享者已经离开"))
                    } else if entry.peers.len() > MAX_VIEWERS {
                        Some(("room/full", "观众已满（最多 20 位）"))
                    } else {
                        entry.peers.insert(
                            peer_id.clone(),
                            Peer { name: sanitize_name(&name), role, sink: Sink::Remote(tx.clone()) },
                        );
                        None
                    }
                };
                if let Some((code, message)) = refusal {
                    let _ = tx.send(Message::Text(
                        ServerOp::Error { code: code.into(), message: message.into() }.text().into(),
                    ));
                    break;
                }
                joined = true;
                let (host, peers) = {
                    let guards = rooms.lock().unwrap();
                    match guards.get(&room_code) {
                        Some(entry) => (
                            entry.host.clone().unwrap_or_default(),
                            roster_of(entry, &peer_id),
                        ),
                        None => (String::new(), Vec::new()),
                    }
                };
                let _ = tx.send(Message::Text(
                    ServerOp::Welcome { me: peer_id.clone(), host, peers }.text().into(),
                ));
                push_roster(&app, &rooms, &room_code);
                let _ = app.emit("ts://share-log", format!("{addr} 加入房间（{peer_id}）"));
            }
            ClientOp::Signal { to, data } => {
                if !joined {
                    continue;
                }
                deliver(&app, &rooms, &room_code, &peer_id, &to, &data);
            }
        }
    }

    if joined {
        rooms.lock().unwrap().get_mut(&room_code).map(|entry| entry.peers.remove(&peer_id));
        push_roster(&app, &rooms, &room_code);
    }
    let _ = app.emit("ts://share-log", format!("{addr} 离开房间"));
    drop(tx);
    let _ = writer_task.await;
}

// ---------------- 观众：连别人的服务端 ----------------

/// 连一台远端信令服务（观众连房主，或房主连自建中继）。
fn spawn_remote(
    server: Arc<SignalServer>,
    my_gen: u64,
    me: String,
    name: String,
    room: String,
    pin: String,
    url: String,
    inbound: mpsc::UnboundedReceiver<String>,
    role: Role,
) {
    let app = server.app.clone();
    let gen = server.gen.clone();
    tauri::async_runtime::spawn(async move {
        let result =
            run_remote(&server, gen.clone(), my_gen, &me, &name, &room, &pin, &url, inbound, role)
                .await;
        if gen.load(Ordering::SeqCst) != my_gen {
            return;
        }
        match result {
            Ok(()) => server.patch(|status| {
                // 中继拒绝时会先发一帧 `error`（房间没人、已有房主、口令不对），
                // 然后立刻断开连接。这里的「连接已断开」会把真正的原因盖掉，
                // 用户只看到一句没头没尾的断开提示——已经进 `error` 就别再覆盖。
                if status.phase == "error" {
                    return;
                }
                status.phase = "off".into();
                status.error = Some(error::server("disconnected", "信令连接已断开"));
            }),
            Err(message) => server.patch(|status| {
                status.phase = "error".into();
                status.error = Some(error::server("connect-failed", message));
            }),
        }
        let _ = app;
    });
}

#[allow(clippy::too_many_arguments)]
async fn run_remote(
    server: &Arc<SignalServer>,
    gen: Arc<AtomicU64>,
    my_gen: u64,
    me: &str,
    name: &str,
    room: &str,
    pin: &str,
    url: &str,
    mut inbound: mpsc::UnboundedReceiver<String>,
    role: Role,
) -> Result<(), String> {
    let (ws, _) = tokio_tungstenite::connect_async(url)
        .await
        .map_err(|e| format!("无法连接 {url}：{e}"))?;
    let (mut writer, mut reader) = ws.split();
    let role_str = match role {
        Role::Host => "host",
        Role::Viewer => "viewer",
    };
    let join = serde_json::json!({ "op": "join", "room": room, "role": role_str, "name": name, "pin": pin });
    writer
        .send(Message::Text(join.to_string().into()))
        .await
        .map_err(|e| e.to_string())?;
    server.log(format!("已连接信令服务 {url}（{role_str}）"));

    loop {
        tokio::select! {
            maybe_text = inbound.recv() => {
                match maybe_text {
                    Some(text) => {
                        if gen.load(Ordering::SeqCst) != my_gen {
                            let _ = writer.send(Message::Close(None)).await;
                            return Ok(());
                        }
                        if writer.send(Message::Text(text.into())).await.is_err() {
                            return Ok(());
                        }
                    }
                    None => {
                        // outbound 被取走或清空：stop_inner / 新一次启动。必须立刻
                        // 返回并关闭 WebSocket，不能等 reader 收到下一帧——中继在
                        // 对端空闲时不会发东西，旧任务会一直占着房间，再次用同一个
                        // 房间号就会得到 server/host-exists。
                        let _ = writer.send(Message::Close(None)).await;
                        return Ok(());
                    }
                }
            }
            message = reader.next() => {
                if gen.load(Ordering::SeqCst) != my_gen {
                    let _ = writer.send(Message::Close(None)).await;
                    return Ok(());
                }
                let Some(Ok(message)) = message else { return Ok(()) };
                match message {
                    Message::Text(text) => handle_server_frame(server, me, url, &text.to_string()),
                    Message::Binary(bytes) => {
                        handle_server_frame(server, me, url, &String::from_utf8_lossy(&bytes))
                    }
                    Message::Ping(payload) => {
                        let _ = writer.send(Message::Pong(payload)).await;
                    }
                    Message::Close(_) => return Ok(()),
                    _ => {}
                }
            }
            else => return Ok(()),
        }
    }
}

fn handle_server_frame(server: &Arc<SignalServer>, me: &str, url: &str, text: &str) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else { return };
    match value.get("op").and_then(|op| op.as_str()).unwrap_or_default() {
        "welcome" => {
            let peers: Vec<PeerView> =
                serde_json::from_value(value.get("peers").cloned().unwrap_or_default()).unwrap_or_default();
            let host = value
                .get("host")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            // `self` 是服务端分配的成员 id，必须用它：本地生成的那个在房间里不存在，
            // 拿错会把「自己」当成别人（成员列表里出现自己、离房判断也失效）。
            let self_id = value
                .get("self")
                .and_then(|v| v.as_str())
                .filter(|id| !id.is_empty())
                .map(|id| id.to_string())
                .unwrap_or_else(|| me.to_string());
            server.patch(|status| {
                status.phase = "ready".into();
                status.host_id = host;
                status.peers = peers;
                status.url = url.to_string();
                status.self_id = self_id;
                status.error = None;
            });
        }
        "roster" => {
            let peers: Vec<PeerView> =
                serde_json::from_value(value.get("peers").cloned().unwrap_or_default()).unwrap_or_default();
            let _ = server.app.emit("ts://share-session-roster", peers);
        }
        "signal" => {
            let from = value.get("from").and_then(|v| v.as_str()).unwrap_or_default();
            let data = value.get("data").and_then(|v| v.as_str()).unwrap_or_default();
            let _ = server
                .app
                .emit("ts://share-signal", serde_json::json!({ "from": from, "data": data }));
        }
        "ping" => {
            // 服务端心跳：回 pong 由写端在下次发送时带上；这里只记一笔，避免死链。
            server.patch(|_| {});
        }
        "error" => {
            let message = value
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("信令服务拒绝")
                .to_string();
            // 中继会带稳定的 `code`（`room/unknown`、`room/host-exists`、`room/pin`、
            // `room/full`）。原样透传成 `server/<reason>`，界面才能给出对症的排障清单，
            // 而不是所有拒绝都叫「信令服务拒绝」。
            let reason = value
                .get("code")
                .and_then(|v| v.as_str())
                .and_then(|code| code.split_once('/'))
                .map(|(_, reason)| reason.to_string())
                .filter(|reason| {
                    !reason.is_empty()
                        && reason
                            .chars()
                            .all(|c| c.is_ascii_lowercase() || c == '-')
                })
                .unwrap_or_else(|| "room-denied".to_string());
            server.patch(|status| {
                status.phase = "error".into();
                status.error = Some(error::server(&reason, message));
            });
        }
        _ => {}
    }
}

// ---------------- 命令 ----------------

#[tauri::command]
pub fn share_signal_status(state: State<'_, Arc<SignalServer>>) -> SignalStatus {
    state.status()
}

#[tauri::command]
pub async fn share_signal_send(
    state: State<'_, Arc<SignalServer>>,
    to: String,
    data: String,
) -> Result<(), String> {
    if data.len() > MAX_FRAME_BYTES {
        return Err(error::server("frame-too-large", "信令超过 256 KB"));
    }
    let server = Arc::clone(state.inner());
    let status = server.status();
    if status.phase != "ready" && status.phase != "listening" {
        return Err(error::server("not-connected", "信令服务还没就绪"));
    }
    let frame = serde_json::json!({ "op": "signal", "to": to, "data": data }).to_string();
    // 判据是「本机是不是服务端」，不是角色：relay 模式下房主也是远端成员，
    // 它的信令必须写自己的 WebSocket，本地房间表里根本没有这个房间。
    if !status.local_server {
        let sender = server.inner.lock().unwrap().outbound.clone();
        let sender = sender.ok_or_else(|| error::server("not-connected", "信令连接已关闭"))?;
        sender
            .send(frame)
            .map_err(|_| error::server("not-connected", "信令连接已断开"))?;
        return Ok(());
    }
    let rooms = server.inner.lock().unwrap().rooms.clone();
    deliver(&server.app, &rooms, &status.room, &status.self_id, &to, &data);
    Ok(())
}

#[tauri::command]
pub async fn share_signal_stop(state: State<'_, Arc<SignalServer>>) -> Result<(), String> {
    stop_inner(Arc::clone(state.inner()))
}

fn stop_inner(server: Arc<SignalServer>) -> Result<(), String> {
    server.gen.fetch_add(1, Ordering::SeqCst);
    {
        let mut guard = server.inner.lock().unwrap();
        if let Some(stop) = guard.stop.take() {
            let _ = stop.send(());
        }
        guard.outbound = None;
        guard.rooms.lock().unwrap().clear();
        guard.status = SignalStatus::default();
    }
    let _ = server.app.emit("ts://share-signal-state", SignalStatus::default());
    Ok(())
}

pub fn setup(app: &tauri::App) {
    app.manage(Arc::new(SignalServer::new(app.handle().clone())));
}

fn lan_ip() -> String {
    // 多试几个目标：只有一个能连通就够（内网里 8.8.8.8 通常到不了，
    // 但本地运营商 DNS 往往通）。全都失败时兜底 127.0.0.1 —— 绝不能返回空串，
    // 否则邀请码里会出现 `ws://:7980` 这种连自己都解析不了的地址。
    for probe in ["8.8.8.8:80", "114.114.114.114:80", "223.5.5.5:80"] {
        let Ok(socket) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)) else { continue };
        if socket.connect(probe).is_err() {
            continue;
        }
        if let Ok(addr) = socket.local_addr() {
            if let IpAddr::V4(ip) = addr.ip() {
                if !ip.is_loopback() && !ip.is_unspecified() {
                    return ip.to_string();
                }
            }
        }
    }
    "127.0.0.1".to_string()
}
