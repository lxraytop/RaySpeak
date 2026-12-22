# 跨网络（外地朋友）使用屏幕共享

屏幕共享分两道路径，**两关都要过**，只解决一个照样看不了：

| 关卡 | 走什么 | 默认状态 | 不通时的现象 |
|---|---|---|---|
| ① 信令 | WebSocket：内置公网中继 `ws://150.109.229.235:8787/ws` | **默认走中继，跨网络开箱可用** | 朋友粘邀请码后**立刻报错**，进不了房间 |
| ② 媒体 | WebRTC P2P（UDP） | STUN 已开，**默认内置公共 TURN 兜底** | 清空 TURN 且打洞失败时：能进房间、看到共享，但画面**一直连接中** |

第一关现在不用配：默认信令方式就是「公网中继」，邀请码里带的是公网地址。
第二关与 NAT 类型有关——只打洞就能直连时，服务器一个字节的画面都不经手。

> **想换成自己的中继**：共享页 →「高级设置」→ 信令方式 →「公网中继」→ 改「中继地址」。
> **新版默认已内置一个第三方公共 TURN**（可在「高级设置 → ICE」替换为自建节点或清空）。
> 能直连时仍然直连；只有打洞失败才走 TURN。公共节点不承诺 SLA；要完全不中转，
> 请清空 TURN，见[第二节](#二只打洞不中转需清空内置-turn)。

```
你的电脑                    公网服务器                    外地朋友
┌──────────┐   ws://中继/ws   ┌───────────────┐            ┌──────────┐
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

## 一、部署自己的中继（可选）

**默认已经有一台可用中继**（`ws://150.109.229.235:8787/ws`），跨网络开箱即用，不需要这一步。
只有想换成自己的服务器、或者想加口令时才需要自己起。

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

## 二、只打洞不中转（需清空内置 TURN）

**能做到，但新版默认会带一个公共 TURN 兜底**，不再是「TURN 为空」。只有直连失败时才会
选中 TURN 候选；想确保服务器零媒体流量 / 不依赖第三方公共节点，要在设置里清空 TURN。
两件事要分清：

| 东西 | 转发什么 | 能不能关掉 |
|---|---|---|
| 自建中继 `server.mjs` | **只有信令**（SDP / ICE 字符串），几 KB/s | 关不掉——没有它外地朋友进不了房间 |
| 内置公共 / 自建 TURN | **画面本身**（DTLS-SRTP 加密，中继也看不到内容） | **清空 TURN 就没有；直连成功时也不会用** |

`server.mjs` 从设计上就只转发字符串、**不解析 `data`**，所以「自建中继」这件事本身
从来不搬运画面。真正决定画面是否经过服务器的，是 App 里**有没有填 TURN**：

- **TURN 留空** → 浏览器/客户端只收集 `host` + `srflx`（STUN 打洞）候选，
  **没有任何 relay 候选可用**，画面 100% 点对点，服务器带宽 ≈ 0。
- **填了 TURN** → 优先仍打洞直连，**只有直连失败时才**走中继兜底。

### 部署步骤（只打洞）

1. 用默认中继，或按[第一节](#一部署自己的中继可选)换成自己的 `server.mjs`（**必须有一个**，否则进不了房间）。
2. **不用装 coturn**。STUN 用 App 默认的两行公共 STUN（Cloudflare / Google）即可——
   STUN 只是「问服务器我的公网地址是什么」，不搬运任何数据。
3. App 里「ICE（STUN / TURN）」：**清空 TURN 地址**（以及用户名 / 密码），禁用内置公共 TURN。
4. 防火墙 / 安全组只放中继那一个 TCP 端口（信令）。3478 和 49152–65535 UDP 都不用放。

### 想自建 STUN（不想依赖公共 STUN）

公共 STUN 偶尔抽风时可以自己起一个，但**必须禁止它分配中继**，否则等于又开了一条中转路：

```bash
apt install -y coturn
```

`/etc/turnserver.conf`：

```ini
listening-port=3478
fingerprint
# 关键：只回答 STUN Binding，拒绝 TURN Allocate —— 永远不会转发媒体
no-relay
no-multicast-peers
no-loopback-peers
no-cli
```

```bash
sed -i 's/^#TURNSERVER_ENABLED=1/TURNSERVER_ENABLED=1/' /etc/default/coturn
systemctl enable --now coturn
```

App 里 STUN 填 `stun:你的域名:3478`，**TURN 仍然留空**。放行 3478 UDP 即可。

### 怎么确认「真的没走中转」

观众端观看时，页面下方状态栏会显示链路类型：

- 显示 **「画面 直连 · xx ms」** → 打洞成功，服务器一个字节画面都没碰。
- 显示 **「画面 中继」** → 走了 TURN 转发（只有填了 TURN 才可能出现）。

判断依据是 ICE 候选类型（`encode.ts` 的 `pathOf()`）：本地或远端候选出现 `relay` 才算中继。

### 代价：打洞失败的场景

打洞要求**至少一方不是对称 NAT**。以下情况会失败，且**只打洞模式下没有兜底**，
观众会一直停在「连接中」：

| 场景 | 说明 |
|---|---|
| 双方都是对称 NAT | 手机热点、校园网、部分运营商宽带、CGNAT（`100.64.0.0/10`） |
| UDP 被封 | 部分公司网络、酒店 Wi-Fi、运营商限制 |
| 双方都在多层 NAT 后面 | 光猫 + 路由器双重 NAT 且都没开 UPnP |

家用宽带之间（Full / Restricted / Port-Restricted Cone）基本都能打通。

### 建议的推进顺序

1. 直接用默认配置连一次（默认中继 + 内置公共 TURN，不需要装任何东西）；
2. 观众状态栏显示「直连」→ 打洞成功，公共 TURN 没参与；
3. 显示「中继」→ 打洞没成功，画面经内置公共 TURN 转发；想换成自己的节点见下一节，
   想彻底不中转则按本节清空 TURN（此时直连失败会一直「连接中」）。

---

## 三、部署 TURN（解决第二关）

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

## 四、放行清单（防火墙 + 云厂商安全组）

**用默认中继时，你什么都不用放**——中继在别人的服务器上。这一节只针对自己起中继/TURN 的人。

| 端口 | 协议 | 用途 | 少了会怎样 |
|---|---|---|---|
| 443 | TCP | `wss://` 信令（走 Caddy/nginx） | 朋友进不了房间 |
| 8787 | TCP | 中继本体（裸 `ws://` 时用；只在本机监听时可不放行） | 同上 |
| 3478 | UDP + TCP | TURN 分配（**只打洞模式不用放**） | 打洞失败后没有兜底，一直连接中 |
| 49152–65535 | UDP | TURN 中继媒体流（**只打洞模式不用放**） | 能连上 TURN 但画面传不过来 |

云服务器（阿里/腾讯/AWS…）的**安全组**和系统防火墙（`ufw` / `firewalld`）是两层，都要放。

> 走[只打洞不中转](#二只打洞不中转需清空内置-turn)时，**只需要放信令那一个 TCP 端口**。
> 1 Mbps 的小水管云服务器也够用——它只转发几 KB/s 的信令。

---

## 五、App 里怎么填

**房主（你）**：

1. 共享页 →「高级设置」→ 信令方式：**默认就是「公网中继」，不用改**。
   - 要换成自己的中继：改「中继地址」（例如 `wss://share.example.com/ws`）
   - 房间名：**留空自动生成**（每次共享一个随机房间号，等于一次性口令）；
     只有想让朋友反复进出同一个房间时才固定成 `FAMILY-1` 这类名字
2. 共享页 →「高级设置」→ ICE（STUN / TURN）：
   - STUN 保持默认两行即可
   - TURN：**默认是内置公共 TURN**；只打洞就清空，想用自己的兜底则填
     `turn:share.example.com:3478`，用户名 / 密码与 `turnserver.conf` 里的 `user=` 一致
3. 复制邀请码发给朋友。状态栏显示「信令 公网中继 · 跨网络可用」就说明第一关已解决。

**观众（朋友）**：粘邀请码 → 加入即可（PIN 已带在邀请码里）。
新版的朋友端默认同样内置公共 TURN，所以房主用默认值时朋友不用填。若房主换成自建
且只有房主侧可达，严格 NAT 下朋友也可能需要填自己的可用 TURN——**TURN 服务器地址和
凭据不会自动随 SDP 下发给对端，双方各自用本机配置的 ICE 服务器收集候选。**

> **中继没设口令时，房间号就是唯一的门禁**：任何猜到房间号的人都能进信令房间。
> 内置中继当前没有设 `SHARE_RELAY_TOKEN`，所以**不要用固定房间名**；
> 自己起中继时建议设上口令（`SHARE_RELAY_TOKEN=xxx`），并让房间 PIN 与它一致。

---

## 六、排错：先判断卡在哪一关

| 现象 | 卡在 | 处理 |
|---|---|---|
| 粘邀请码后立刻失败 / 一直「连接中」但房间列表是空的 | ① 信令 | 确认信令方式是「公网中继」、地址可达（`curl -i http://中继:8787/health` 应返回 JSON） |
| 提示「房间里还没有共享者」 | ① 信令 | 正常：让对方先点「开始共享」，再粘邀请码 |
| 提示「这个房间里已经有另一位共享者」 | ① 信令 | 两个人用了同一个固定房间名；清空房间名让它随机生成 |
| 进得了房间、能看到共享者，画面一直转圈 | ② 媒体 | 先看观众状态栏：一直「连接中」说明打洞失败。确认没有清空内置 TURN；公共节点可能波动，可重试或换自建 TURN。自建时检查 3478 与 49152–65535 UDP 在**安全组和系统防火墙**都放行 |
| 画面能出，但几秒后断 | ② 媒体 | 中继端口段被防火墙截断（只放行了 3478）；或服务器带宽不够 |
| 观众状态栏显示「中继」 | ② 媒体 | 正常兜底现象：打洞没成功，流量在走 TURN（默认是公共节点，或你自建的节点）。想彻底不中转就清空 TURN，但直连失败时无兜底 |
| 状态栏显示「信令 本机信令（仅局域网）」 | ① 信令 | 还在用本机信令，到「高级设置」切回「公网中继」 |
| 朋友说 PIN 不对 | ① 信令 | `SHARE_RELAY_TOKEN` 与邀请码里的 PIN 不一致 |

---

## 七、带宽提醒

**只打洞直连时，服务器带宽 ≈ 0**（只有几 KB/s 信令），画质再高也不占服务器。

TURN 转发时，**服务器的出向带宽 = 观众数 × 单路码率**：

| 画质 | 单路码率 | 3 个观众走 TURN |
|---|---|---|
| 720p30 | 约 8 Mbps | 约 24 Mbps |
| 1080p30 | 约 17.9 Mbps | 约 54 Mbps |
| 原画 1920×1200@60 | 24 Mbps（受上行预算夹住） | 约 72 Mbps |

> 码率按**实际编码像素数**算：1920×1200@60 自动码率约 33.2 Mbps，但客户端把上行预算
> 固定在 24 Mbps（`src/share/host.ts` 的 `DEFAULT_UPLINK_CAP`），所以单人实际跑 24 Mbps。

所以：能打洞直连就别让 TURN 兜底（它只在直连失败时才用），小带宽的云服务器建议把默认画质
降到 1080p30 或 720p30。

---

## 八、相关文档

- [SHARE_RELAY.md](SHARE_RELAY.md) — 中继线协议与自测
- [SCREEN_SHARE.md](SCREEN_SHARE.md) — 屏幕共享整体架构
