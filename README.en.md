<div align="center">

![RemoteBridge Logo](https://raw.githubusercontent.com/Aswellle/RemoteBridge/main/apps/desktop/colorfulbridge.png?v=2)

# RemoteBridge

**Zero open ports. Your files, anywhere.**

[中文文档](./README.md)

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
[![Last Commit](https://img.shields.io/github/last-commit/Aswellle/RemoteBridge?style=flat-square&color=green)](https://github.com/Aswellle/RemoteBridge/commits/main)

</div>

---

**RemoteBridge is a self-hosted remote file access and transfer tool** — it turns your PC into a private file gateway that you own.

Run a lightweight Host on your computer; it opens only **outbound** connections. Then enter a PIN in any browser on any device to browse, preview, upload, and download files from that computer. **No port forwarding, no VPN, no public IP, and no uploading your files to a third-party cloud.**

> Free "access your own PC files remotely" from port mapping, VPNs, SSH, and complex network setup — make it something you do in a browser.

---

## Table of Contents

- [Why RemoteBridge](#why-remotebridge)
- [Quick Start](#quick-start)
- [How It Works](#how-it-works)
- [Key Features](#key-features)
- [Security Model](#security-model)
- [Tech Stack](#tech-stack)
- [Deployment](#deployment)
- [Testing](#testing)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [License](#license)

---

## Why RemoteBridge

| | RemoteBridge | Traditional VPN / Tailscale | Cloud drive | Port mapping / RDP |
|---|---|---|---|---|
| **How you open it** | Enter a PIN in the browser | Install & configure a client | Upload, then download | Public IP + port mapping |
| **Port exposure** | Zero ports (outbound only) | Network-level, larger surface | None | Exposes services directly |
| **Where files live** | Always on your PC | Not involved | Copy stored by a third party | On your PC |
| **Privacy** | Data never passes through third-party storage | Depends on nodes you trust | Controlled by the drive | Self-held |
| **Setup cost** | Install one app, minutes | Medium | Low | High |

**RemoteBridge is for you if you want to:**

- Access your office or home PC files remotely **without installing a VPN client**
- Hand large files to someone directly **without first uploading them to a cloud drive**
- Reach your home NAS/server from a phone/tablet browser **without wrestling router port mapping**
- Give QA/designers a **read-only preview** without granting SSH or full system access
- Own the relay server yourself, keeping data **off third-party drives**

---

## Quick Start

### 🚀 I'm a user (download & install)

Download the installer for your platform from [Releases](https://github.com/Aswellle/RemoteBridge/releases), install it, and launch the Host. Pick either of two connection modes:

1. **Self-hosted Relay**: point the app at your own relay address (see Deployment below).
2. **Someone else's Relay**: enter the address they gave you.

> **Local Relay (optional advanced feature)**: the default installer no longer bundles the local Relay, and it does not start automatically. To run a relay on the same machine, use a build that includes it (`pnpm --filter @remotebridge/desktop package:win:local-relay`, or build `apps/server` first in dev mode), then enable it manually under Settings → Advanced → Local Relay. Existing local-relay configs from older versions migrate the "start with the app" setting once while keeping the relay address unchanged.

### ☁️ I want to self-host (Docker Compose)

```sh
git clone https://github.com/Aswellle/RemoteBridge.git
cd RemoteBridge

# Generate two independent JWT secrets
openssl rand -base64 48   # first → JWT_SECRET
openssl rand -base64 48   # second → JWT_REFRESH_SECRET

# Edit .env with your secrets and domain
cp .env.example .env

# Start everything
docker compose up -d
```

Visit `https://<your-domain>` — Caddy automatically obtains a Let's Encrypt certificate. Three services, each with a single job:

- **`server`** — relay server (SQLite persistence, non-root, resource-limited)
- **`web`** — Next.js web client (standalone build, health-checked)
- **`caddy`** — TLS reverse proxy (automatic HTTPS, full security headers)

### 🛠 I'm a developer (local development)

Requires Node >= 22.12.0 and pnpm.

```sh
git clone https://github.com/Aswellle/RemoteBridge.git
cd RemoteBridge
bash scripts/setup.sh          # one-time setup (install deps and build shared)

# The relay server does not read .env files: configuration comes from environment
# variables (the root .env.example documents them; Docker Compose reads .env from
# the repo root automatically). Export them in your shell as needed:
export JWT_SECRET="$(openssl rand -base64 48)"
export JWT_REFRESH_SECRET="$(openssl rand -base64 48)"
export ALLOWED_ORIGINS=http://localhost:3000

pnpm dev                       # all services with hot reload
# Relay server  → http://localhost:3002
# Web client    → http://localhost:3000
# Desktop app   → Electron window
```

Start individual services:

```sh
pnpm --filter @remotebridge/server dev     # relay only
pnpm --filter @remotebridge/web dev        # web only
pnpm --filter @remotebridge/desktop dev    # desktop Host only
```

Tests:

```sh
pnpm --filter @remotebridge/<pkg> test     # unit tests (shared / server / desktop / web)
pnpm test:e2e                              # browser E2E (Playwright + axe-core)
```

The E2E suite lives in `e2e/` and runs in a real browser through Playwright:
`a11y-smoke.spec.ts` covers axe rules, dual-theme screenshot baselines, heading
outlines, landmarks, skip links, and reduced motion; `dashboard-flows.spec.ts`
and `preview-flows.spec.ts` stub the relay with `page.route` /
`page.routeWebSocket` (message outbox delivery states, the mobile drawer and
composer, ranged streaming preview, text windowing, focus rings);
`desktop-renderer-a11y.spec.ts` drives the built desktop renderer with a mocked
`window.electronAPI`; `file-list-perf.spec.ts` checks large-directory pagination
and keyboard focus. Only the desktop renderer spec needs a prior
`pnpm --filter @remotebridge/desktop build`; the rest need no backend. Visual
baseline tests are tagged `@visual-baseline` and skipped in CI with
`--grep-invert @visual-baseline`. If Playwright's bundled Chromium cannot be
downloaded locally, set `E2E_CHANNEL=chrome` to use the system Chrome
(screenshot baselines still assume the bundled Chromium):

```sh
E2E_CHANNEL=chrome pnpm test:e2e --grep-invert @visual-baseline
```

> **Desktop native module note**: `better-sqlite3` v13 is N-API-based and ships platform prebuilds shared by Node 22 and Electron 45, so no Electron-specific rebuild is needed. `node-datachannel` (loaded only when RTC is enabled) is also a native module. Run `node scripts/check-native-modules.cjs` to smoke-check that native modules load on this machine.

---

## How It Works

RemoteBridge uses a **relay server architecture**: the Host only opens outbound WebSocket connections, and the browser reaches the Host through the relay, keyed by session ID.

```
  Your PC (Host) ────outbound────►  Relay Server  ◄─────  Any device's browser
  Electron app                       cloud VPS / self-hosted        web client
```

```
1. Start Host   →  it connects out to the relay and registers as online
2. Generate PIN →  Host mints an 8-char short-lived PIN (default 5 min), share it
3. Browser connects → enter PIN, the relay opens a session; browse/preview/download/upload
```

### Two transfer paths

File data travels over the **WSS relay** by default; when RTC is enabled (see below), it automatically attempts **WebRTC DataChannel peer-to-peer transfer**, falls back through **TURN** on restricted networks, and **falls back to WSS** if that fails entirely.

```mermaid
flowchart LR
    H[Desktop Host] <-->|WSS control plane + signaling| R[Relay Server]
    B[Browser Client] <-->|WSS control plane + signaling| R
    H -. WebRTC DataChannel direct .-> B
    H -. restricted networks via TURN .-> T[(TURN / coturn)]
    T -.-> B
    H ==>|default path: WSS file tunnel| R
    R ==> B
```

> **About RTC / P2P**: the next-gen transport (signaling relay, WebRTC DataChannel, short-lived STUN/TURN credentials, P2P upload/download with fallback) is implemented but **disabled by default** — enable it by setting the relay's `RTC_SIGNALING_ENABLED=true` together with `RB_RTC_ENABLED=1` on the desktop and `NEXT_PUBLIC_RTC_ENABLED=true` on the web. Without TURN configured it is STUN-only or falls back to WSS; when P2P fails, confirmed bytes are kept and resumed over Relay HTTP with Range. `RTC_KILL_SWITCH=1` / `RTC_ROLLOUT_PERCENT` provide a kill switch and staged rollout; it never hard-claims a direct connection on complex networks.

---

## Key Features

### Connection & Pairing

| Feature | Description |
|---------|-------------|
| 🔌 **Zero-config connection** | Host opens outbound connections only — no port forwarding, VPN, or dynamic DNS; NAT/firewall traversal inherent |
| 🔑 **PIN-based pairing** | Short-lived 8-char PIN (default 5 min, up to 24 h), enter in browser to connect; HMAC-indexed O(1) auth |
| 🖥️ **Optional local Relay** | Advanced feature: with a desktop build that includes the local Relay, start/stop it manually under Settings → Advanced → Local Relay; the default installer does not bundle it |
| 🔁 **Self-healing reconnect** | Unlimited reconnect with exponential backoff on both ends; Host reconnection rebuilds the session room |

### File Transfer

| Feature | Description |
|---------|-------------|
| 📁 **Browse & download** | Whitelisted directory browsing, HTTP Range resume, 256 KB binary-frame streaming |
| 📤 **Streaming upload** | Browser → Host binary chunked streaming (File.stream + self-describing frames), atomic write, 100 MB per file / 5 concurrent per Host |
| 👁️ **In-browser preview** | Image, PDF, video, and text preview; PDF opens in the browser's built-in reader (embedded only after the `%PDF-` header check); large files (>50 MB) auto partial-load the first 1 MB |
| ⚡ **Stateful transfer engine** | Explicit lifecycle (cancel/backpressure/integrity), end-to-end backpressure to disk read, transfer protocol v2 (magic + CRC32C frames) and Host SQLite transfer checkpoints, runtime WS message schema validation |
| 🔄 **Resumable transfers** | Downloads resume via HTTP Range (a P2P failure keeps the resume point); uploads keep the temp file 10 min after disconnect and resume from Host-written bytes (including after Host restart) |
| 🧩 **Next-gen transport (optional)** | WebRTC DataChannel peer-to-peer + STUN/TURN NAT traversal + automatic WSS fallback (disabled by default) |
| 📦 **Batch download** | Multi-select in the list (up to 20) into the transfer center |

### Security & Isolation

| Feature | Description |
|---------|-------------|
| 🔒 **Session management** | Revoke any client session instantly from the desktop; transfers are cancelled on revocation |
| 🛡️ **Active content isolation** | HTML/SVG forced to attachment download, never inline; PathGuard V2 allowlist + system blocklist + symlink resolution + TOCTOU mitigation |
| 🔗 **Opaque resource handle** | File paths never enter URLs; the relay issues TTL-bound opaque `resourceId`s |
| 🏷️ **Token rotation & replay detection** | Versioned Host/refresh token rotation; old versions valid only within a grace window; replay revokes the session |

### Deployment & Experience

| Feature | Description |
|---------|-------------|
| 💬 **Real-time messaging** | Outbox-backed message persistence: persisted before delivery, states for queued/saved/delivered, idempotency-key resend after reconnect, redelivery when the Host comes online, read sync |
| 📊 **Security audit** | All file access (allowed/denied) written to audit logs, viewable in the web client |
| 🔄 **Auto-update** | Packaged desktop app checks GitHub Releases shortly after startup; manual check and install on the About page |
| 🐳 **Fully self-hosted** | One-command Docker Compose deploy, Caddy automatic TLS |
| 📱 **PWA support** | Installable to desktop/home screen, offline static caching, cache cleared on sign-out |
| 🛡️ **Production-grade security** | httpOnly cookie tokens, CSP, non-root containers, resource limits, security headers |

---

## Security Model

RemoteBridge treats security as the default, not an option:

- **Path validation**: every file operation is checked against a user allowlist and a system-sensitive blocklist; PathGuard V2 longest-match, symlink resolution, Windows case normalization, TOCTOU mitigation
- **PIN authentication**: bcrypt hashing + HMAC partial index for O(1) lookup
- **Download tokens**: one-time UUIDs bound to the requester `clientId`, 30-minute expiry
- **Opaque resource handle**: `filePath` never enters a URL; the relay issues TTL-bound `resourceId`s
- **JWT separation**: access (2 h) and refresh (30 d) tokens signed with independent keys; refresh tokens carry a `use: 'refresh'` claim and are rejected on WebSocket handshake
- **httpOnly cookies**: web tokens live in `HttpOnly; SameSite=Strict` cookies — invisible to JavaScript, defending against XSS theft
- **CSRF origin validation**: state-changing requests with cookies validate Origin/Referer, rejecting mismatches with `CSRF_ORIGIN_REJECTED`
- **Connection & message rate limits**: per-IP/global/per-Host connection caps, per-connection token buckets, malformed messages rate-limited before parsing
- **Active content isolation**: the desktop file server forces `attachment` + `application/octet-stream` for HTML/HTM/XHTML/SVG, and the web client refuses inline preview for the same extensions, offering download only
- **Self-hosted certificate trust**: the desktop merges the system trust store and can import your self-hosted relay's root certificate (`REMOTEBRIDGE_EXTRA_CA_CERT` or via Settings) — no need to disable TLS verification
- **Electron sandbox**: renderer `sandbox: true` + strict CSP, `window.open()` and external navigation denied; PDF preview uses the browser's built-in reader after both Host and browser verify the bytes start with `%PDF-` (mismatches return `CONTENT_MISMATCH` or offer download) instead of relying on an iframe sandbox
- **Production hardening**: `trustProxy: true` (rate limiting by real client IP), 1 MB body limit, non-root containers, resource limits, security headers

---

## Tech Stack

**🖥️ Desktop Host (Electron 45 · Node 24)**
- Main process: Electron 45 · Node 24; local file server Fastify + per-transfer AbortController
- Storage: better-sqlite3; `electron-store` for identity/config, `safeStorage` for sensitive fields
- Optional RTC/P2P: node-datachannel (loaded only when RTC is enabled) + chunked DataChannel transfer

**🔗 Relay Server (Fastify 5)**
- HTTP/WS: Fastify + `@fastify/websocket`; SQLite (better-sqlite3 + Drizzle typed queries)
- Transfer: stateful Transfer Engine (cancel/backpressure/integrity) + RTC signaling broker + short-lived STUN/TURN credentials + multi-instance control plane (forwarded over Redis Pub/Sub when `RB_REDIS_URL` is set)

**🌐 Web Client (Next.js 16 · React 19)**
- Next.js 16 App Router · React 19 · Tailwind CSS v4 · framer-motion
- State: a single Zustand store (connection/files/messages/transfers unified, including the message outbox and transfer recovery)

**📦 Shared Protocol**
- Protocol types: TypeScript interfaces + runtime message validators (fail-closed) + path security
- Transfer module: Transfer Engine (TransferRecord / BaseTransferManager) + binary frame codec (v1 and v2 with magic + CRC32C) + file signature magic table + opaque resource handles

**🛠️ Tooling**
- pnpm workspaces · Turborepo · electron-vite; testing Vitest · happy-dom
- CI: dependency audit → build → typecheck → lint → four test suites (with coverage gates) → E2E (including a Windows desktop job) + CodeQL analysis
- Workspace versions move independently: currently desktop `3.0.0` · server `1.2.0` · web `1.1.0` · shared `1.1.0`

> **Deployment shape**: a single instance runs by default with session room state in memory. With `RB_REDIS_URL` set, RTC signaling, control messages, and session revocation are forwarded between instances over Redis Pub/Sub; binary file frames, however, only travel between WebSockets on the same instance, so multi-instance deployments require session-affinity routing (see Deployment). `/health` returns `instance_id`, version, database probe, active transfers, RTC summary, and the `cluster` self-check block.

---

## Deployment

### Docker Compose (production, recommended)

```sh
# Set domain and secrets in .env, then:
docker compose up -d
```

**Production hardening**: non-root (uid 1001) · server ≤1 CPU / 512 MB, web ≤0.5 CPU / 256 MB · log rotation `max-size: 10m` · `no-new-privileges` blocks privilege escalation · `depends_on: service_healthy` accepts traffic only when ready · Caddy completes HSTS / X-Content-Type-Options / X-Frame-Options / Referrer-Policy / Permissions-Policy

**Optional TURN fallback** (when RTC direct transfer is enabled): set `ICE_STUN_URLS` / `ICE_TURN_URLS` / `TURN_SHARED_SECRET` in `.env` alongside a coturn instance for a relay path on restricted networks. Multi-region deployments can use `TURN_REGIONS` (JSON) and `TURN_DEFAULT_REGION`.

**Multi-instance deployments**: setting `RB_REDIS_URL` forwards RTC signaling, control messages and session revocation between instances over Redis Pub/Sub (single-instance stays the default). Binary file frames, however, **only travel between WebSockets on the same instance**, so a session's Host and Client connections must land on the same instance — the reverse proxy needs session-affinity routing. Without it, file requests return `503 HOST_ON_OTHER_INSTANCE` (distinct from a real `502 HOST_OFFLINE`), and the `cluster` block in `/health` reports `dataPlane: "local-socket"` with the requirement spelled out.

### Bare Metal

```sh
bash scripts/deploy-server.sh   # build shared and server artifacts (run via systemd)
```

systemd unit: `deploy/systemd/remotebridge-server.service` (reads `/opt/remotebridge/.env` as `EnvironmentFile`). Health check: `GET /health` returns the database write probe and table row counts, `instance_id`, version, active transfers, RTC summary, and (in multi-instance mode) the `cluster` block; `/health/live` only reports process liveness, while `/health/ready` includes the DB write probe and returns 503 on failure.

### Reverse proxy (single instance + Nginx)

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

### Build the desktop client

```sh
pnpm --filter @remotebridge/desktop package:win    # Windows NSIS installer
pnpm --filter @remotebridge/desktop package:mac    # macOS DMG (arm64)
pnpm --filter @remotebridge/desktop package:linux  # Linux AppImage
```

---

## Testing

All four packages have Vitest suites (24 / 48 / 55 / 53 test files for shared / server / desktop / web); the server suite auto-spawns a relay on `:3099` — no manual setup:

```sh
pnpm --filter @remotebridge/shared test
pnpm --filter @remotebridge/server test    # auto-spawns relay on :3099
pnpm --filter @remotebridge/desktop test
pnpm --filter @remotebridge/web test
```

Browser E2E runs via `pnpm test:e2e` (see Quick Start); CI also runs `pnpm lint`, per-package typecheck, the desktop packaging assertion, and coverage gates.

---

## Documentation

| Document | Description |
|----------|-------------|
| [Production Deployment Guide](docs/生产环境部署与使用指南.md) | Docker deploy, Caddy config, ops runbook, troubleshooting |
| [User Manual](docs/使用说明书.md) | End-user operation manual |
| [CHANGELOG](CHANGELOG.md) | Version history |

---

## Contributing

1. Fork and clone the repo
2. Run `bash scripts/setup.sh` to install dependencies
3. Make changes — after editing the shared package, rebuild with `pnpm --filter @remotebridge/shared build`
4. Ensure checks pass: `pnpm lint`, per-package typecheck, and all four test suites (`pnpm --filter @remotebridge/<pkg> test`)
5. Open a Pull Request against `main`

---

## License

[MIT](LICENSE)

---

## ⭐ Support This Project

If RemoteBridge is helpful to you, we'd love a ⭐️ Star!

[![Star History Chart](https://api.star-history.com/svg?repos=Aswellle/RemoteBridge&type=Date)](https://star-history.com/#Aswellle/RemoteBridge&Date)
