# 跨网络（外地朋友）使用屏幕共享

默认配置下，屏幕共享**只在同一局域网可用**。外地朋友连不上不是 bug，是两道路径都没配：

| 关卡 | 走什么 | 默认状态 | 不通时的现象 |
|---|---|---|---|
| ① 信令 | WebSocket：房主本机 `ws://<内网IP>:7980` | 房主自带服务，地址是内网 IP | 朋友粘邀请码后**立刻报错**，进不了房间 |
| ② 媒体 | WebRTC P2P（UDP） | STUN 已开，**TURN 为空** | 能进房间、能看到「xxx 正在共享」，但画面**一直连接中** |

第一关与公网部署有关，第二关与 NAT 类型有关。**两关都要过**，只解决一个照样看不了。

```
你的电脑                    公网服务器                    外地朋友
┌──────────┐   wss://域名/ws   ┌───────────────┐            ┌──────────┐
│ RaySpeak │ ───────────────► │ 中继（信令）    │ ◄───────── │ RaySpeak │
│ 房主      │                  │ node server   │            │ 观众      │
└──────────┘                  └───────────────┘            └──────────┘
     │                                                              │
     │        ② 媒体：先尝试 STUN 打洞直连，失败则走 TURN 中继           │
     └───────────────────────► ┌───────────────┐ ◄───────────────────┘
                              │ coturn（TURN） │
                              └───────────────┘
```

中继**只转发信令字符串**（SDP/ICE），看不到也解不开画面；画面要么点对点，要么经 TURN 转发
（DTLS-SRTP 加密，TURN 也看不到内容）。

---

## 一、部署中继（解决第一关）

仓库自带零依赖实现：`server/share-relay/server.mjs`（只需要 Node ≥ 18）。

### 1. 起服务

```bash
# 先手动跑一次确认能起来
PORT=8787 SHARE_RELAY_TOKEN=换成你自己的口令 node server/share-relay/server.mjs
# 输出：RaySpeak 共享中继已启动：ws://0.0.0.0:8787/ws
```

正式用建议挂 systemd（`/etc/systemd/system/rayspeak-relay.service`）：

```ini
[Unit]
Description=RaySpeak share relay
After=network.target

[Service]
Type=simple
User=www-data
WorkingDirectory=/opt/rayspeak
Environment=PORT=8787
Environment=SHARE_RELAY_TOKEN=换成你自己的口令
ExecStart=/usr/bin/node /opt/rayspeak/server/share-relay/server.mjs
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```bash
systemctl enable --now rayspeak-relay
```

> `SHARE_RELAY_TOKEN` 就是观众加入房间时填的 **PIN**（App 里同一个字段）。
> 不设等于任何能连上的人都能进房间，公网上强烈建议设。

### 2. 套 HTTPS（推荐）

浏览器/WebView2 对 `ws://` 没有硬性限制，但公网上明文信令容易被拦，且很多网络环境会封非 TLS。
用 Caddy 最省事（自动签证书）：

```caddyfile
share.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

用 nginx 的话记得转发 Upgrade 头：

```nginx
location /ws {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 3600s;
}
```

客户端地址写 `wss://share.example.com/ws`（Caddy 场景直接写域名即可，路径 `/ws` 或 `/` 都行）。

### 3. 自测

```bash
node server/share-relay/selftest.mjs          # 本地协议自测
curl -i https://share.example.com/ws          # 应返回 426 / 提示文字，说明反代通了
```

---

## 二、部署 TURN（解决第二关）

STUN 只能「发现自己的公网地址」。只要任何一方是**对称 NAT**（校园网、手机热点、部分运营商）
或 UDP 被封，打洞就失败——这时必须有 TURN 转发兜底。

### 1. 安装与配置

```bash
apt install -y coturn
```

`/etc/turnserver.conf`：

```ini
listening-port=3478
fingerprint

# 长期凭据（与 App 里填的用户名/密码一致）
lt-cred-mech
user=rayspeak:换成你自己的密码
realm=share.example.com

# 中继端口段：必须与防火墙放行范围一致
min-port=49152
max-port=65535

# 云服务器一般是公网 IP 直接绑在网卡上，不需要 external-ip；
# 如果 TURN 在 NAT 后面（内网机器 + 端口转发），写成 external-ip=公网IP/内网IP
# external-ip=203.0.113.10/10.0.0.5

no-multicast-peers
no-loopback-peers
no-cli
```

启用并启动：

```bash
sed -i 's/^#TURNSERVER_ENABLED=1/TURNSERVER_ENABLED=1/' /etc/default/coturn
systemctl enable --now coturn
systemctl status coturn
```

> **用 `turn:`（UDP/TCP 3478）就够**。`turns:`（TLS 5349）需要受信任的正式证书——
> 客户端没有暴露「跳过证书校验」的开关，自签证书会直接握手失败。

### 2. 验证 TURN 可用

```bash
turnutils_uclient -u rayspeak -w 换成你自己的密码 -p 3478 share.example.com
```

看到 `success` / 分配到 relay 地址即正常。

---

## 三、放行清单（防火墙 + 云厂商安全组）

| 端口 | 协议 | 用途 | 少了会怎样 |
|---|---|---|---|
| 443 | TCP | `wss://` 信令（走 Caddy/nginx） | 朋友进不了房间 |
| 8787 | TCP | 中继本体（只在本机监听时可不放行） | 同上 |
| 3478 | UDP + TCP | TURN 分配 | 打洞失败后没有兜底，一直连接中 |
| 49152–65535 | UDP | TURN 中继媒体流 | 能连上 TURN 但画面传不过来 |

云服务器（阿里/腾讯/AWS…）的**安全组**和系统防火墙（`ufw` / `firewalld`）是两层，都要放。

---

## 四、App 里怎么填

**房主（你）**：

1. 共享页 → 房间 → 信令方式选 **自建中继**；
   - 中继地址：`wss://share.example.com/ws`
   - 房间名：起一个固定的，例如 `FAMILY-1`（留空会自动生成，但朋友换一次就得重发邀请码）
2. 共享页 → ICE 与媒体 → 展开「自定义 STUN / TURN」：
   - STUN 保持默认两行即可
   - TURN：`turn:share.example.com:3478`
   - TURN 用户名 / 密码：与 `turnserver.conf` 里的 `user=` 一致
3. 复制邀请码发给朋友。**地址栏不再显示「仅局域网」标签**就说明第一关已解决。

**观众（朋友）**：粘邀请码 → PIN 填中继口令（邀请码里已带）→ 加入即可。
朋友**不需要**填 TURN——TURN 地址是通过 SDP/ICE 交换过去的，房主配好就行。

---

## 五、排错：先判断卡在哪一关

| 现象 | 卡在 | 处理 |
|---|---|---|
| 粘邀请码后立刻失败 / 一直「连接中」但房间列表是空的 | ① 信令 | 确认信令方式是「自建中继」、地址是 `wss://域名/ws`、服务器 443 放行；`curl -i https://域名/ws` 看是否可达 |
| 进得了房间、能看到共享者，画面一直转圈 | ② 媒体 | 填 TURN；确认 3478 与 49152–65535 UDP 在**安全组和系统防火墙**都放行；`turnutils_uclient` 自测 |
| 画面能出，但几秒后断 | ② 媒体 | 中继端口段被防火墙截断（只放行了 3478）；或服务器带宽不够 |
| 地址栏显示「仅局域网」 | ① 信令 | 还在用本机信令，切到自建中继 |
| 朋友说 PIN 不对 | ① 信令 | `SHARE_RELAY_TOKEN` 与邀请码里的 PIN 不一致 |

---

## 六、带宽提醒

TURN 转发时，**服务器的出向带宽 = 观众数 × 单路码率**：

| 画质 | 单路码率 | 3 个观众走 TURN |
|---|---|---|
| 720p30 | 约 4–6 Mbps | 约 15 Mbps |
| 1080p30 | 约 8–12 Mbps | 约 35 Mbps |
| 原画 1920×1200@60 | 约 15–25 Mbps | 约 70 Mbps |

所以：能打洞直连就别让 TURN 兜底（它只在直连失败时才用），小带宽的云服务器建议把默认画质
降到 1080p30 或 720p30。

---

## 七、相关文档

- [SHARE_RELAY.md](SHARE_RELAY.md) — 中继线协议与自测
- [SCREEN_SHARE.md](SCREEN_SHARE.md) — 屏幕共享整体架构
