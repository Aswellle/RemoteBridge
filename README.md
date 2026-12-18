<div align="center">

![RemoteBridge Logo](https://raw.githubusercontent.com/Aswellle/RemoteBridge/main/apps/desktop/colorfulbridge.png?v=2)

# RemoteBridge

**零端口穿透，随处访问你的电脑文件**

[English](./README.en.md)

</div>

<div align="center">

[![Release](https://img.shields.io/github/v/release/Aswellle/RemoteBridge?style=flat-square&color=brightgreen)](https://github.com/Aswellle/RemoteBridge/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/Aswellle/RemoteBridge/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/Aswellle/RemoteBridge/actions/workflows/ci.yml)
[![CodeQL](https://img.shields.io/github/actions/workflow/status/Aswellle/RemoteBridge/codeql.yml?branch=main&style=flat-square&label=CodeQL)](https://github.com/Aswellle/RemoteBridge/actions/workflows/codeql.yml)
[![License](https://img.shields.io/badge/License-MIT-brightgreen?style=flat-square)](LICENSE)
<br/>
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-607D8B?style=flat-square)](https://github.com/Aswellle/RemoteBridge/releases)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?style=flat-square&logo=docker&logoColor=white)](docker-compose.yml)
[![Downloads](https://img.shields.io/github/downloads/Aswellle/RemoteBridge/total?style=flat-square&color=blue&label=Downloads)](https://github.com/Aswellle/RemoteBridge/releases)

</div>

---

**RemoteBridge 是一个自托管的远程文件访问与传输工具**——让你的电脑成为真正属于自己的私人文件入口。

在你的电脑上运行一个轻量 Host，它只发起**出站**连接；之后你在任何设备的浏览器里输入一次 PIN，就能浏览、预览、上传和下载这台电脑上的文件。**不需要端口转发、不需要 VPN、不需要公网 IP，也不需要把文件上传到第三方网盘。**

> 把「远程访问自己的电脑文件」从端口映射、VPN、SSH 和复杂网络配置中解放出来，变成一个打开浏览器就能完成的事。

---

## 目录

- [为什么选择 RemoteBridge](#为什么选择-remotebridge)
- [快速开始](#快速开始)
- [工作原理](#工作原理)
- [核心特性](#核心特性)
- [安全机制](#安全机制)
- [技术栈](#技术栈)
- [部署](#部署)
- [测试](#测试)
- [文档](#文档)
- [贡献指南](#贡献指南)
- [开源协议](#开源协议)

---

## 为什么选择 RemoteBridge

| | RemoteBridge | 传统 VPN / Tailscale | 云网盘 | 端口映射 / RDP |
|---|---|---|---|---|
| **打开方式** | 浏览器输入 PIN | 安装客户端、配置 | 上传后再下载 | 公网 IP + 端口映射 |
| **端口暴露** | 零端口（仅出站连接） | 网络级，攻击面更大 | 无 | 直接把服务暴露公网 |
| **文件存放** | 始终在你电脑上 | 不涉及 | 副本存第三方 | 在你电脑上 |
| **隐私** | 数据不经过第三方存储 | 依赖你所信任的节点 | 由网盘掌控 | 自持 |
| **上手成本** | 装一个 App，几分钟 | 中 | 低 | 高 |

**RemoteBridge 适合你，如果你：**

- 在家/在外面想访问公司或家里的电脑文件，**不想装 VPN 客户端**
- 想把大文件直接给对方，**不想先传到某个云盘再分享链接**
- 想从手机/平板浏览器访问家中 NAS/服务器，**不想折腾路由器端口映射**
- 想给测试/设计师一个**只读预览入口**，而不开放 SSH/完整系统权限
- 想自己掌控中继服务器，**数据不落第三方网盘**

---

## 快速开始

### 🚀 我只是用户（下载安装）

从 [Releases](https://github.com/Aswellle/RemoteBridge/releases) 下载对应平台的安装包，在你的电脑上安装并登录 Host。两种接入方式任选：

1. **自托管 Relay**：把 Relay 地址填到设置里（详见下方部署）。
2. **使用别人搭建的 Relay**：直接填入对方提供的地址。

> **本地 Relay（可选高级功能）**：默认安装包不再内置本地 Relay，也不会随启动自动运行。需要在本机直接运行 Relay 时，请使用包含本地 Relay 的构建（`pnpm --filter @remotebridge/desktop package:win:local-relay`，或开发模式下先构建 `apps/server`），然后在「设置 → 高级 → 本地 Relay」手动启用。旧版本中使用本机 Relay 的配置会在升级时一次性迁移「随应用启动」设置，并保持原 Relay 地址不变。

### ☁️ 我要自托管（Docker Compose）

```sh
git clone https://github.com/Aswellle/RemoteBridge.git
cd RemoteBridge

# 生成两个独立的 JWT 密钥
openssl rand -base64 48   # 第一个 → JWT_SECRET
openssl rand -base64 48   # 第二个 → JWT_REFRESH_SECRET

# 编辑 .env，填入密钥和域名
cp .env.example .env

# 启动
docker compose up -d
```

启动后访问 `https://<你的域名>`，Caddy 自动申请 Let's Encrypt 证书。三个服务各司其职：

- **`server`** —— 中继服务器（SQLite 持久化，非 root 运行，资源受限）
- **`web`** —— Next.js 网页客户端（独立构建，健康检查）
- **`caddy`** —— TLS 反向代理（自动 HTTPS，完整安全响应头）

### 🛠 我是开发者（本地开发）

```sh
git clone https://github.com/Aswellle/RemoteBridge.git
cd RemoteBridge
bash scripts/setup.sh          # 一键初始化

cp apps/server/.env.example apps/server/.env
# 编辑 .env，填入 JWT_SECRET、JWT_REFRESH_SECRET、ALLOWED_ORIGINS

pnpm dev                       # 全部服务热更新启动
# 中继服务器 → http://localhost:3002
# 网页客户端 → http://localhost:3000
# 桌面应用   → Electron 窗口
```

单独启动：

```sh
pnpm --filter @remotebridge/server dev     # 仅中继服务器
pnpm --filter @remotebridge/web dev        # 仅网页客户端
pnpm --filter @remotebridge/desktop dev    # 仅桌面 Host
```

测试：

```sh
pnpm --filter @remotebridge/<pkg> test     # 单元测试（shared / server / desktop / web）
pnpm test:e2e                              # 浏览器端 E2E（Playwright + axe-core）
```

E2E 分三类：`a11y-smoke.spec.ts` 跑真实 Chromium 里的 axe 规则与双主题截图；
`dashboard-flows.spec.ts` 与 `preview-flows.spec.ts` 用 `page.route` /
`page.routeWebSocket` 接管 Relay，验证消息投递状态、滚动粘性、移动端抽屉、
区间流式预览与文本窗口化，不需要起后端。本机若无法下载 Playwright 自带的
Chromium，设 `E2E_CHANNEL=chrome` 改用系统 Chrome（截图基线仍以自带 Chromium 为准）：

```sh
E2E_CHANNEL=chrome pnpm test:e2e
```

> **桌面端 Native 模块说明**：`better-sqlite3` 需与 Electron ABI 匹配。若桌面应用崩溃提示 `NODE_MODULE_VERSION` 不匹配，Windows 下运行 `.\scripts\dev-desktop.ps1`，macOS / Linux 下运行 `cd apps/desktop && npx @electron/rebuild -f -w better-sqlite3`。

---

## 工作原理

RemoteBridge 采用**中继服务器架构**：Host 只发起出站 WebSocket 连接，浏览器通过 Relay 按会话 ID 与 Host 建立通道。

```
  你的电脑 (Host) ─────出站连接────►  中继服务器 (Relay)  ◄───── 任意设备的浏览器
  Electron 应用                       云端 VPS / 自托管              网页客户端
```

```
1. 启动 Host   →  它主动连上 Relay，注册在线状态
2. 生成 PIN    →  Host 生成 8 位短效 PIN（默认 5 分钟），分享给对方
3. 浏览器连接  →  输入 PIN，Relay 建立会话，即可浏览/预览/下载/上传
```

### 两条传输路径

文件数据默认走 **WSS Relay 中继**；在启用了 RTC 能力时（见下），会自动尝试 **WebRTC DataChannel 点对点直传**，受限于网络时通过 TURN 兜底，全程失败则**自动回退到 WSS**。

```mermaid
flowchart LR
    H[桌面 Host] <-->|WSS 控制面 + 信令| R[中继服务器 Relay]
    B[浏览器 Client] <-->|WSS 控制面 + 信令| R
    H -. WebRTC DataChannel 直传 .-> B
    H -. 受限网络经 TURN 中转 .-> T[(TURN / coturn)]
    T -.-> B
    H ==>|默认路径：WSS 文件隧道| R
    R ==> B
```

> **关于 RTC / P2P**：下一代传输（信令、WebRTC DataChannel、STUN/TURN）已在当前版本实现，但出于稳定性考虑**默认关闭**——桌面端通过 `RB_RTC_ENABLED=1`、网页端通过 `NEXT_PUBLIC_RTC_ENABLED=true` 开启，且 TURN 未配置时只会 STUN-only 或回退 WSS，不会在复杂网络下硬宣传「必定直连」。

---

## 核心特性

### 连接与配对

| 特性 | 说明 |
|------|------|
| 🔌 **零配置连接** | Host 仅发起出站连接，无需端口转发、VPN、动态 DNS；NAT/防火墙天然穿透 |
| 🔑 **PIN 码配对** | 8 位短效 PIN（默认 5 分钟，可配置至 24 小时），浏览器输入即连；HMAC 索引 O(1) 认证 |
| 🖥️ **可选本地 Relay** | 高级功能：使用包含本地 Relay 的桌面构建时，可在「设置 → 高级 → 本地 Relay」手动启动/停止；默认安装包不内置 |
| 🔁 **断线自愈** | 两端无限重连（指数退避），Host 重连后自动重建会话房间 |

### 文件传输

| 特性 | 说明 |
|------|------|
| 📁 **浏览与下载** | 白名单目录浏览，HTTP Range 断点续传，256 KB 二进制帧流式传输 |
| 📤 **流式上传** | 浏览器 → Host 二进制分块流式传输（File.stream + 自描述帧），原子写入，单文件 100 MB、每 Host 5 并发 |
| 👁️ **浏览器内预览** | 图片、PDF、文本预览；PDF 在沙盒 iframe 中打开；大文件（>50 MB）自动分片加载前 1 MB |
| ⚡ **有状态传输引擎** | 显式生命周期（取消/背压/完整性校验），端到端背压反馈至磁盘读取，运行时 WS 消息 schema 校验 |
| 🔄 **断点续传** | 下载 HTTP Range 续传；上传断线后保留临时文件 10 分钟，重连后从 Host 已写入字节继续（含 Host 重启恢复） |
| 🧩 **下一代传输（可选）** | WebRTC DataChannel 点对点直传 + STUN/TURN NAT 穿透 + 自动回退 WSS（默认关闭） |
| 📦 **批量下载** | 列表勾选（最多 20 个）一键进入传输中心 |

### 安全与隔离

| 特性 | 说明 |
|------|------|
| 🔒 **会话管理** | 桌面端即时吊销任意会话，旧 token 即刻失效；撤销会话时级联取消传输 |
| 🛡️ **主动内容隔离** | HTML/SVG 等主动内容强制下载附件，永不内联执行；PathGuard V2 路径白名单 + 系统黑名单 + 符号链接解析 + TOCTOU 缓解 |
| 🔗 **不透明资源句柄** | 文件路径不进入 URL，Relay 签发带 TTL 的 opaque resourceId |
| 🏷️ **令牌轮换与重放检测** | Host/Refresh token 版本化轮换，旧版本仅在宽限窗口内可用，重放即吊销会话 |

### 部署与体验

| 特性 | 说明 |
|------|------|
| 💬 **实时消息** | 持久化消息历史，WebSocket 不可用时自动回退 REST |
| 📊 **安全审计** | 所有文件访问（允许/拒绝）写入审计日志，Web 端可查看 |
| 🔄 **自动更新** | 桌面端启动时检查 GitHub Releases 新版本 |
| 🐳 **完全自托管** | Docker Compose 一条命令部署，Caddy 自动 TLS |
| 📱 **PWA 支持** | 可安装到桌面/主屏，离线静态资源缓存，退出会话清空缓存 |
| 🛡️ **生产级安全** | httpOnly Cookie 令牌、CSP、非 root 容器、资源限制、安全响应头 |

---

## 安全机制

RemoteBridge 把安全作为默认行为，而非可选项：

- **路径校验**：每次文件操作前，路径经过用户白名单与系统敏感目录黑名单双重校验；PathGuard V2 最长路径匹配、符号链接解析、Windows 大小写规范化、TOCTOU 缓解
- **PIN 码认证**：bcrypt 哈希存储 + HMAC 部分索引 O(1) 查找
- **下载令牌**：一次性 UUID，绑定请求方 `clientId`，30 分钟过期
- **不透明资源句柄**：`filePath` 永不进入 URL，Relay 签发带 TTL 的 `resourceId`
- **JWT 分离**：访问令牌（2 h）与刷新令牌（30 d）独立签名密钥；刷新令牌带 `use: 'refresh'` 声明，WebSocket 连接时拒绝
- **httpOnly Cookie**：网页端令牌存于 `HttpOnly; SameSite=Strict` Cookie，JavaScript 不可读，防 XSS 窃取
- **CSRF 来源校验**：带 cookie 的状态变更请求校验 Origin/Referer，不匹配返回 `CSRF_ORIGIN_REJECTED`
- **连接与消息限流**：按 IP/全局/单 Host 限制连接数，每连接令牌桶限速，畸形消息解析前即限速
- **自托管证书信任**：桌面端合并系统信任库，并可导入自托管 Relay 的根证书（`REMOTEBRIDGE_EXTRA_CA_CERT` 或设置页导入），无需关闭 TLS 校验
- **Electron 沙盒**：渲染进程 `sandbox: true` + 严格 CSP；PDF 预览使用无 `allow-same-origin` 的沙盒 iframe
- **生产加固**：`trustProxy: true`（反向代理后按真实 IP 限流）、1 MB 请求体上限、非 root 容器、资源限制、安全响应头

---

## 技术栈

**🖥️ 桌面 Host（Electron 45 · Node 24）**
- 主进程 Electron 45 · Node 24；本地文件服务器 Fastify + 每传输 AbortController
- 本地存储 better-sqlite3；`electron-store` 持久化身份与配置，`safeStorage` 加密敏感字段

**🔗 中继服务器（Fastify 5）**
- HTTP/WS 服务 Fastify + `@fastify/websocket`；SQLite（better-sqlite3 + Drizzle 类型查询）
- 传输引擎：有状态 Transfer Engine（取消/背压/完整性校验）+ RTC 信令 Broker + STUN/TURN 短时凭证

**🌐 网页客户端（Next.js 16 · React 19）**
- Next.js 16 App Router · React 19 · Tailwind CSS
- 状态管理：单一 Zustand Store（连接/文件/消息/传输统一状态）

**📦 共享协议层**
- 协议类型：TypeScript 接口 + 运行时消息校验器 + 路径安全校验
- 传输模块：Transfer Engine（TransferRecord / BaseTransferManager）+ 二进制帧编解码 + 不透明资源句柄

**🛠️ 工程化**
- pnpm workspaces · Turborepo · electron-vite；测试 Vitest · happy-dom
- CI：构建 → 类型检查 → Lint → 测试（含 Windows 桌面 Job + CodeQL 分析）

> **单实例约束**：一个 Relay 服务处理所有 WS 连接与文件代理（有状态房间存内存）。`/health` 返回 `instance_id`（启动时生成或 `RB_INSTANCE_ID` 指定），供负载均衡区分实例；水平扩展需 Redis 化房间状态，当前无计划。

---

## 部署

### Docker Compose（生产环境，推荐）

```sh
# 在 .env 中设置域名和密钥，然后：
docker compose up -d
```

**生产加固**：非 root 运行（uid 1001）· server ≤1 CPU / 512 MB、web ≤0.5 CPU / 256 MB · 日志轮转 `max-size: 10m` · `no-new-privileges` 阻止提权 · `depends_on: service_healthy` 就绪后才收流量 · Caddy 补全 HSTS / X-Content-Type-Options / X-Frame-Options / Referrer-Policy / Permissions-Policy

**可选：TURN 兜底**（启用 RTC 直传时）：在 `.env` 配置 `ICE_STUN_URLS` / `ICE_TURN_URLS` / `TURN_SHARED_SECRET`，配合 coturn 提供复杂网络下的中继路径。多区域部署可用 `TURN_REGIONS`（JSON）与 `TURN_DEFAULT_REGION`。

**多实例部署**：设置 `RB_REDIS_URL` 后，RTC 信令、控制消息与会话吊销经 Redis Pub/Sub 在实例间转发（单实例默认不启用）。但**二进制文件帧只在本地 WebSocket 之间流动**，因此同一会话的 Host 与 Client 连接必须落在同一实例——反向代理需要按会话做粘性路由。缺少粘性路由时，文件请求会返回 `503 HOST_ON_OTHER_INSTANCE`（与真正的 `502 HOST_OFFLINE` 区分），`/health` 的 `cluster` 块也会给出 `dataPlane: "local-socket"` 与对应要求说明。

### 裸机部署

```sh
bash scripts/deploy-server.sh   # tsc 编译 → systemd 运行
```

systemd 单元文件：`deploy/systemd/remotebridge-server.service`。健康检查：`GET /health` 返回中继状态、数据库写入探针及表行数。

### 反向代理（单实例 + Nginx）

```nginx
location /ws {
    proxy_pass http://127.0.0.1:3002;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
}
location /api/v1/proxy {
    proxy_pass http://127.0.0.1:3002;
    proxy_buffering off;
    proxy_read_timeout 300s;
}
```

### 桌面客户端构建

```sh
pnpm --filter @remotebridge/desktop package:win    # Windows NSIS 安装包
pnpm --filter @remotebridge/desktop package:mac    # macOS DMG (arm64)
pnpm --filter @remotebridge/desktop package:linux  # Linux AppImage
```

---

## 测试

四个包均有 Vitest 测试套件；服务端套件自动在 `:3099` 启动中继，无需手动准备：

```sh
pnpm --filter @remotebridge/shared test
pnpm --filter @remotebridge/server test    # 自动启动中继于 :3099
pnpm --filter @remotebridge/desktop test
pnpm --filter @remotebridge/web test
```

---

## 文档

| 文档 | 说明 |
|------|------|
| [生产环境部署与使用指南](docs/生产环境部署与使用指南.md) | Docker 部署、Caddy 配置、运维速查、故障排查 |
| [使用说明书](docs/使用说明书.md) | 用户操作手册 |
| [CHANGELOG](CHANGELOG.md) | 版本变更记录 |

---

## 贡献指南

1. Fork 并克隆仓库
2. 执行 `bash scripts/setup.sh` 安装依赖
3. 修改代码——编辑 shared 包后需重新构建（`pnpm --filter @remotebridge/shared build`）
4. 确保测试通过：`pnpm --filter @remotebridge/server test && pnpm --filter @remotebridge/web test`
5. 向 `main` 分支提交 Pull Request

---

## 开源协议

[MIT](LICENSE)

---

## ⭐ 支持这个项目

如果 RemoteBridge 对你有帮助，欢迎给一个 ⭐️ Star！
