# Repository Guidelines

RemoteBridge is a relay-based remote file-access system. An Electron **desktop host** makes an outbound WebSocket connection to a cloud **relay server**, and a **web client** connects to the same relay — no inbound ports, no VPN, no port forwarding. Pairing is done with a short-lived 8-digit PIN.

```
Web browser  ──────►  Relay server  ◄──────  Desktop host
 (Next.js)          (Fastify + WS)         (Electron)
```

All four packages share protocol types from `@remotebridge/shared`.

---

## Architecture & Data Flow

### Packages (pnpm workspace + Turborepo)

|`shared`|`packages/shared`|WS message types, REST API types, path-security utils, file-tunnel codec, JWT/rate-limit config constants, **protocol validators (V2)**, **range validation helpers (V2)**, **transfer engine model + base manager**|
|`server`|`apps/server`|Fastify relay — auth, routing, file proxy/tunnel, SQLite (Drizzle), security logs, **Transfer Engine registry (V2)**|
|`desktop`|`apps/desktop`|Electron 45 host — WS client to relay, local Fastify file server, auto-updater, optional local relay (opt-in, not packaged by default), **per-transfer AbortController (V2)**|
|`web`|`apps/web`|Next.js 16 App Router client — Zustand store, WS manager, file browser/download UI, **active content isolation (V2)**|

### Connection flow

1. `POST /auth/register-host` → host row + Host JWT (90d)
2. `POST /auth/generate-pin` → 8-char PIN (bcrypt hash + HMAC index, 5 min TTL), shown out-of-band to user
3. `POST /auth/connect` (PIN) → client access JWT (2 h) + refresh JWT (30 d) set as **httpOnly cookies** (`rb_access`, `rb_refresh`, `SameSite=Strict`)
4. Both sides open WebSocket (`?type=host` with `Authorization: Bearer` / `?type=client` with 30s single-use ticket); relay routes by `sessionId` room

### File transfer

- **Download/preview:** web → relay issues `CMD_REQUEST_DOWNLOAD/PREVIEW` → host responds `RESP_*_READY` → relay hijacks HTTP reply and streams `CMD_FETCH_FILE` binary frames (256 KB chunks, 4 MB backpressure watermark, Range preserved for resume)
- **Upload (web → host):** chunked through WS relay using V2 binary frames. Before sending, the web client lists the Host's configured upload directories (`CMD_LIST_UPLOAD_TARGETS`) and prechecks same-name conflicts (`CMD_UPLOAD_PRECHECK`); `UPLOAD_START` carries `targetCategory` + `conflictPolicy` (`rename` default / `skip` / `overwrite`), an optional `integrity: { algorithm: 'sha256', digest }` declaration computed over the file before streaming (shared incremental Sha256, no full-file buffer), and `resumable: true`. The Host hashes the ordered bytes it actually writes and compares at finalize before rename; a mismatch deletes the temp file and returns `RESP_UPLOAD_ERROR` with `code: 'HASH_MISMATCH'`. When a resumable upload's client disconnects, the Host pauses it: the temp file and metadata are retained for 10 minutes (max 10 paused), the active slot is released, and `CMD_UPLOAD_RESUME` lets the reconnected client continue from Host-reported `receivedBytes`/`nextSeq`; the Host re-reads the temp file to rebuild the SHA-256 state before accepting more chunks. Non-resumable clients keep disconnect-cancels semantics. If the page is reloaded, the web persists upload metadata in `sessionStorage` and offers a re-selection prompt; the user picks the same file and the Host resumes from its recorded offset. Resumable uploads also write a `.rb-upload-*.json` sidecar next to the temp file, so a Host process restart scans the configured upload dirs at startup and restores paused uploads whose temp file is younger than the resume TTL — the restore point comes from the transfer journal's `durable_offset` and the temp file is truncated to it (bytes written after the last fsync are discarded), with the sidecar + file size used only when the journal has no checkpoint for that upload; `HOST_OFFLINE` pauses in-flight uploads and `HOST_ONLINE` re-queries the resume offset. The Host enforces the policy both at start (skip fast-fail) and at finalize (re-check + overwrite replace). The Host reports Host-confirmed bytes with throttled `RESP_UPLOAD_PROGRESS`; the web shows that instead of locally sent bytes. Client send waits when `bufferedAmount` exceeds 4 MB (30 s timeout → cancel); the relay closes a client with 4009 if the host socket buffer exceeds 8 MB, so a slow Host cannot grow relay memory without bound
- **Binary framing:** non-empty chunks use self-describing binary WS frames (`file-tunnel-codec.ts`, ADR-004); empty/error stay JSON

### Security model

- Path allowlist (user config) + system-sensitive-blocklist (`security.ts`); blacklist checked BEFORE whitelist
- One-time UUID download tokens bound to `clientId`, 30 min TTL, SQLite-persisted
- Access/refresh JWTs signed with **independent** keys; refresh token has `use:'refresh'` claim (rejected on WS)
- **Refresh rotation:** sessions carry `refresh_version` + `refresh_rotated_at`; refresh tokens embed `ver`. Successful refresh bumps the version and issues a new token; an older version is accepted only one step behind within a 10 s grace window (concurrent tabs) and otherwise treated as replay → session revoked, transfers cancelled, resources invalidated, client WS disconnected (`REFRESH_TOKEN_REUSED`). Body-path refresh returns the new refresh token; cookie-path rotates Set-Cookie
- WS auth via 30 s single-use ticket (`GET /auth/ws-ticket`) so tokens never appear in URLs (ADR `httponly-cookie-token-design.md`)
- Electron renderer: `sandbox: true`, strict CSP, sandboxed iframe for PDF preview
- Opaque `resourceId` registry (30 min TTL) so `filePath` never appears in URLs

### State

- **Relay:** in-memory single-instance room state (`connection-registry.ts`, ADR-005); restart self-heals via reconnect
- **Transfer Engine (V2):** in-memory transfer registry (`server/ws/transfer-registry.ts`, driven by `file-tunnel.ts`) with per-transfer state machine, sequence/byte integrity validation, and session-scoped cancellation
- **Web:** single Zustand store (`app-store.ts`) + localStorage for session metadata and host history
- **Desktop:** `electron-store` (config with `safeStorage` encryption) + `better-sqlite3` (download tokens, auth); per-transfer `AbortController` registry (`desktop/ws-client/file-tunnel.ts`)

### Transfer Engine (V2 — RB-P0-01/02/03)

Protocol state machine:
```
CMD_FETCH_FILE → TRANSFER_ACCEPTED → STREAMING → COMPLETED
                                           ├── FAILED
                                           └── CANCELLED (via CMD_CANCEL_TRANSFER)
```

Key invariants:
- Each transfer has a unique `transferId` and explicit `TransferState` (PENDING → ACCEPTED → STREAMING → COMPLETED | FAILED | CANCELLED)
- Terminal states are irreversible: `BaseTransferManager` ignores `markStreaming`/`recordBytes`/`complete`/`fail` after COMPLETED/FAILED/CANCELLED, and duplicate `begin` never resets an existing record; terminal records are retained up to `maxRetainedTerminal` (default 1000) then evicted
- Relay file-tunnel failure paths must end all three layers together (`failFileTransfer`): local tunnel map, `transferRegistry`, and the proxy callback — otherwise `/health` active counts leak
- Cancel is protocol-level (`CMD_CANCEL_TRANSFER`), idempotent, and propagates: browser close → Relay sends cancel → Host aborts disk read via `AbortController`
- Session revoke cancels all session-bound transfers before disconnecting client
- Sequence gaps and byte-count mismatches trigger `FAILED` state
- HTTP writable backpressure (`raw.write()` drain) propagates to Host disk read
- Audit log written on each cancellation (fire-and-forget to `security_logs`)

### Binary protocol framing

**Download direction** (Host→Relay, `file-tunnel-codec.ts`):
```
[0] version=1 | [1] flags (bit0=eof, bit1=hasMeta iff seq===0) | [2-3] transferIdLen u16BE
[...] transferId ASCII | [u32BE] seq
-- if hasMeta: totalSize u64BE, rangeStart u64BE, rangeEnd u64BE,
   contentTypeLen u16BE + UTF-8 bytes, fileNameLen u16BE + UTF-8 bytes
-- remaining bytes: raw chunk payload
```

**Upload direction** (Client→Relay→Host):
```
[0] version=1 | [1] flags (bit0=eof) | [2-3] transferIdLen u16BE | [...] transferId ASCII
[u32BE] seq | [u32BE] dataLen | [...] payload
```

Browser side hand-builds the same layout with `DataView` (no `Buffer` in browsers).

### Transfer boundary (Next-Gen M1)

Control messages, directory/session/auth, progress and cancellation stay on the existing Relay WebSocket. File binary chunks go through the platform-neutral `TransferTransport` contract (`packages/shared/src/transfer/transport.ts`: `info`/`isOpen`/`getBufferedAmount`/`waitForCapacity`/`sendFrame`/`onFrame`/`onClose`/`close`, with `BaseTransferTransport` handling listener cleanup and idempotent close). Current adapters:

- Web `apps/web/src/lib/transfer/relay-ws-transport.ts` — wraps the control socket; upload chunks in `app-store.ts::streamUpload` are sent through it. `close()` only detaches listeners; it never closes the shared control channel.
- Desktop `apps/desktop/src/main/ws-client/relay-ws-transport.ts` — wraps `RelayClient.sendRaw/onBinary/getBufferedAmount`; the download tunnel sends through it.

Host disk I/O is transport-neutral and must be reused, not forked, by future DataChannel transports: `apps/desktop/src/main/transfer/file-stream.ts` (inclusive Range read loop, seq/eof, AbortSignal, capacity hook) and `apps/desktop/src/main/transfer/upload-writer.ts` (temp-file write/drain, `fdatasync` flush, close). Write failures are typed: `UploadWriteError` carries `WRITE_BACKPRESSURE_TIMEOUT` / `WRITE_STREAM_CLOSED` / `WRITE_STREAM_ERROR`, and a drain timeout is a failure — never a silent "continue writing". PathGuard, download tokens, hash, quota, conflict policy and resume sidecars remain in their existing callers. Durable recovery points live in `transfer/journal.ts` (local SQLite `transfers` table): `received_offset` is "written to the stream", `durable_offset` is "fsynced and committed" and is the only value usable for resume; `transfer/checkpoint.ts` decides when to fsync + commit (byte threshold or 1.5 s, forced on eof/pause) so per-chunk writes never hit SQLite.

`ConnectionProfile` (`@remotebridge/shared`, migration in `apps/desktop/src/main/config/connection-profile.ts`): legacy `relayUrl`/`relayApiUrl` map to `local` when both hosts are loopback, otherwise `custom`. `connect` (RemoteBridge Connect; legacy `cloud` is normalized to it) is available only when `REMOTEBRIDGE_CONNECT_API_URL`/`REMOTEBRIDGE_CONNECT_WS_URL` are explicitly set; no official domain is hardcoded. With `RB_DEFAULT_CONNECT_PROFILE=1`, a fresh install defaults to Connect, while any existing user with a custom Relay URL keeps it. The Settings page offers Local / RemoteBridge Connect / Custom plus Auto / Relay-only / Legacy WS transfer policy and a P2P IP-exposure notice. RTC is gated by `RB_RTC_ENABLED` (Desktop) and `NEXT_PUBLIC_RTC_ENABLED` (Web), both default false; when off, every transfer stays on the legacy WSS Relay. Embedded Relay remains `127.0.0.1`-only.

RTC signaling (`apps/server/src/ws/rtc-signaling.ts`) is a session-scoped broker for `RTC_SIGNAL` (`packages/shared/src/ws-types.ts`, schema in `protocol/schemas.ts`, direction `both`). Routing derives the target exclusively from authenticated `ConnectionMeta`: Client→Host uses the client's own host/session; Host→Client requires `payload.clientId` bound to the same host and session. It enforces a per-connection token bucket, a 60-second `signalId` dedupe window and a per-session candidate quota, returns generic `RTC_*` errors, never persists SDP/candidates and never logs their contents. Disabled by default via `RTC_SIGNALING_ENABLED`; when off, valid `RTC_SIGNAL` frames receive `RTC_DISABLED`. Legacy file transfer is untouched.

RTC PeerConnection (M3) — Desktop `apps/desktop/src/main/peer/peer-manager.ts` uses `node-datachannel` (lazy `require`, only when `RB_RTC_ENABLED=1`), follows browser-offer/host-answer, accepts only `rb-file-v1`, queues remote candidates until the offer is applied, classifies the selected candidate pair as `direct` (host/srflx) or `turn` (relay), and closes on failed/closed/disconnected-timeout, session revoke or control disconnect. `peer/setup.ts` wires it into `RelayClient`; any native load failure falls back to Legacy WSS. Web `apps/web/src/lib/peer/peer-manager.ts` uses native `RTCPeerConnection`, serializes signaling, queues candidates, supports `restartIce()`, and derives the path from `getStats()`. `node-datachannel` is externalized in `electron.vite.config.ts`; its platform `.node` is covered by `asarUnpack: ['**/*.node']`. Verification harness: `node scripts/peer-spike-browser.cjs` (Chromium ↔ node-datachannel echo + SHA-256; prefix with `ELECTRON_RUN_AS_NODE=1 <packaged electron>` to exercise the Electron Node runtime).

Transfer protocol v2 — `packages/shared/src/transfer/` now holds a versioned wire protocol alongside the unchanged v1 codecs: `identity.ts` (`TransferIdentityV2` with transferId/attemptId/peerGeneration, `TransferManifestV2`, `TransferAckV2` with `received`/`written`/`checkpointed`/`committed`, and the wire error-code list), `frame-v2.ts` (magic `RB` + version 2; header carries transferId/attemptId/generation/attemptSeq/chunkSeq/offset/payloadLength/CRC32C, kinds `data`/`manifest`/`ack`; decoding validates length before allocation and rejects trailing bytes, unknown flags/versions and identity mismatches), `receiver.ts` (seq+offset+generation checks, duplicate chunks are idempotent ACKs that never re-append, `durableOffset` only advances after fsync), `sender.ts` (credit + `maxInFlightBytes` window; only ACKs advance progress, so `send()` is never treated as delivery), `flow-control.ts` (`BufferedAmountGate`: high/low watermark, low-watermark event with poll fallback, close/abort/timeout all exit), `session.ts` (`TransferSession`: one PENDING→ACCEPTED→STREAMING→COMPLETED/PAUSED/FAILED/CANCELLED machine for P2P, WSS and HTTP Range; `switchPath` keeps the confirmed durable offset across fallbacks) and `compat.ts` (v1/v2 detection by magic, version negotiation, compatibility matrix). v1 parsers and golden fixtures (`test/transfer-golden-fixtures.test.ts`) are kept so rolling upgrades stay safe.

P2P file transfer (M4/M5) — control messages `CMD_P2P_TRANSFER_START/CANCEL`, `CMD_P2P_UPLOAD_STOP` and `RESP_P2P_TRANSFER_*` / `RESP_P2P_UPLOAD_STOPPED` go over the existing Relay WS (relay routes them like other CMD/RESP); file chunks use `packages/shared/src/transfer/p2p-frame-codec.ts` (`Uint8Array`/`DataView`, strict version/kind/flags/length checks; optional first-frame ETag under flag bit 2). Host `apps/desktop/src/main/peer/p2p-transfer.ts` reuses `openAuthorizedDownload` + `streamFileRange` for downloads (DownloadToken/clientId binding, whitelist, TOCTOU, Range) and `beginUploadTransfer` + `processUploadChunkData` for uploads (temp file, hash, quota, conflict policy, atomic rename). Downloads may authorize via a one-time `p2pHandle` (`transfer/p2p-download-auth.ts`) instead of exposing the download token; the handle maps to token + clientId + sessionId and is consumed once. Upload pausing reuses the 10-minute `pausedUploads`/sidecar machinery (`pauseUploadTransfer`), and `CMD_P2P_UPLOAD_STOP` returns the Host-confirmed `receivedBytes/nextSeq` from disk. Web `apps/web/src/lib/peer/p2p-transfer.ts` implements the streaming download client (bounded write queue, ETag/size validation, idle-timeout fallback) and the upload client (failure does not auto-cancel, so the Host keeps a resume point). `apps/web/src/lib/peer/session.ts` owns the per-WS-session PeerConnection/P2pTransferClient singleton; `hooks/useWebSocket.ts` routes `RTC_SIGNAL` and P2P control messages into it when `NEXT_PUBLIC_RTC_ENABLED` is on. `lib/download/source-router.ts` prefers P2P and falls back to `/proxy/resource` with Range/If-Range; `lib/download/download-sink.ts` streams via `showSaveFilePicker` when available, stages in OPFS (`lib/download/opfs-staging.ts`: chunk data in `rb-downloads/<downloadId>.part`, metadata in IndexedDB so a page refresh can resume from the recorded byte count; a changed file name/size/ETag/Last-Modified or an expired record discards the staging instead of splicing two versions) and otherwise enforces a bounded Blob path — the OPFS sink only delivers on `finish()` and keeps staging on abort. The save target must be picked inside the click handler (`lib/download/save-target-store.ts`: `beginSaveTargetPick` runs `showSaveFilePicker` synchronously to keep the user activation, then persists the handle in IndexedDB keyed by `downloadId` with a 24 h TTL); on `finish()` the staged content is exported chunk by chunk via `StagingHandle.exportTo` into that handle, falling back to a Blob save when the permission is no longer `granted`. Upload sources can be persisted the same way (`lib/upload/source-handle-store.ts`, `uploadId` key, 1 h TTL): files from `showOpenFilePicker` carry a `FileSystemFileHandle`, `store/app-store.ts::sendFile` saves it, `restoreUploadSources` re-opens the file after a refresh when permission is still granted, and `ResumeUploadsPrompt` requests permission inside the user gesture when it has degraded to `prompt`. `transfer/transfer-registry.ts` locks a transferId to one transport (WS or P2P); `WebRtcDataChannelTransport` on both ends does bufferedAmount backpressure, AbortSignal and detach-only close because one DataChannel per session is shared. RTC still defaults off; when off, all transfers stay on Legacy WSS. End-to-end spikes: `node scripts/peer-p2p-transfer-e2e.cjs` (300 KB download + 200 KB upload) and `node scripts/peer-p2p-resume-e2e.cjs` (p2pHandle + 120 KB Range resume + mid-upload channel loss → Host-confirmed offset → WS resume, all SHA-256 compared).

Connect staging (M7) — `deploy/staging/` runs the Connect stack with a temporary non-official domain `connect.staging.localhost` (Caddy internal TLS → web/server; coturn with the same TURN secret). `scripts/staging-connect-smoke.cjs` starts server/web/HTTPS+WSS proxy/coturn on this machine, verifies health, privacy page, ICE/TURN credentials, WSS RTC_SIGNAL and binary forwarding, and drives Chromium through the PIN UI to the dashboard. `CONNECT_MAX_ACTIVE_SESSIONS_PER_HOST/CLIENT` cap Connect sessions; the rollback switches are `RTC_SIGNALING_ENABLED=false`, `NEXT_PUBLIC_RTC_ENABLED=false` (web rebuild) and `RB_RTC_ENABLED=0` (desktop). The `/privacy` page documents data handling and P2P IP exposure.

TURN/ICE and network diagnostics (M6) — `GET /api/v1/network/ice-config` (`apps/server/src/routes/network.ts`, Host JWT or Client cookie/Bearer) returns STUN plus coturn REST-style short-lived TURN credentials (`apps/server/src/rtc/ice-config.ts`: `username=<expiry>:rb:<role>:<hash>`, `credential=base64(HMAC-SHA1(sharedSecret, username))`). The shared secret never leaves Server/Coturn. Partial TURN configuration fails closed (`ICE_CONFIG_UNAVAILABLE`), and `ICE_POLICY=relay` without TURN also fails closed; requests may tighten to `relay` but never loosen it. Issuance is rate-limited per route plus `TURN_CREDENTIAL_MAX_PER_HOUR` / `TURN_CREDENTIAL_GLOBAL_MAX_PER_MINUTE` (`rtc/credential-quota.ts`). Desktop fetches the config through `peer/ice-config-client.ts` (cached until `expiresAt-60s`, env fallback, periodic refresh) and passes structured `{hostname,port,relayType,username,password}` servers to node-datachannel; relay-only without TURN disables P2P and keeps Legacy WSS. Web fetches the same endpoint (`lib/peer/ice-config.ts`, cached, build-time STUN as fallback) before creating `WebPeerSession`. Both ends report `RTC_STATS` (path direct/turn/relay/failed, candidate types, protocol, RTT, bytes; no IP/SDP/candidate text) over the existing WS; the relay consumes it and aggregates in `apps/server/src/rtc/metrics.ts`, exposed at `/health.rtc` and Host-authenticated `/api/v1/metrics/rtc` with failure-rate/TURN-budget warn logs. TransferCenter labels `P2P` / `P2P·TURN` / `中继`. coturn staging: `deploy/coturn/` (entrypoint-generated `use-auth-secret` config, quotas/bandwidth caps, private-peer denial, TLS only when certs exist). TURN relay-only spike: `node scripts/peer-turn-e2e.cjs` (skips explicitly when `TURN_URLS` + credentials/secret are not provided).

Message outbox (phase 6): `MSG_TEXT` is persisted before it is relayed. `apps/server/src/ws/message-outbox.ts` (`insertMessageRecord`) runs a transaction that allocates a per-session monotonic `seq` (`messages.seq`, unique per session via a partial index) and de-duplicates by `(session_id, idempotency_key)` — a repeated key returns the existing row, and a unique-index race is resolved by re-reading it. `ws/handler.ts` replies `ERROR { code: 'MESSAGE_PERSIST_FAILED' }` and does not relay when the write fails, otherwise it replies `MSG_ACCEPTED { messageId, seq, acceptedAt }` and injects `seq` into the relayed payload. Receivers confirm with `MSG_DELIVERED { messageId, deliveredAt }` after local persistence; the relay forwards it as `MSG_DELIVERY_RECEIPT` to the original sender (Desktop: `ws-client/handlers.ts`; Web: `store.reportMessageDelivered`). `GET /messages/:sessionId?sinceSeq=` is the incremental cursor (`gt(seq)` + ascending), used by `store.syncMessagesSinceSeq` on reconnect; `POST /messages/:sessionId/read` sets `read_at` for `host_to_client` rows. The web keeps unsent text in a sessionStorage outbox (`apps/web/src/lib/message-outbox.ts`, 24 h TTL, 100 entries, 5 attempts, exponential backoff) and replays it on reconnect with the same `idempotencyKey`, so a resend never writes a second row. Delivery state (`queued`/`accepted`/`delivered`/`read`/`failed`) is rendered on the message bubble using the shared labels/hints in `packages/shared/src/message-status-ui.ts`; the Desktop IPC only reports submit success/failure, so its UI shows the minimum common states (`sending`/`submitted`/`failed`) and never claims `saved`/`delivered`/`read`. M8 hardening — Host identity signing (M8.1): the Host persists an ECDSA P-256 key pair in the config store (`hostIdentityPrivateKey` encrypted via safeStorage, `hostIdentityPublicKey` SPKI base64url) and signs the answer SDP DTLS fingerprint together with the browser's per-offer `challenge` (`RTC_SIGNAL` optional `challenge` on offer / `hostIdentity` on answer, strict schema in `protocol/schemas.ts`). The web client verifies the signature and fingerprint before applying the answer, pins the host public key per `hostId` in localStorage (`rb-host-identity:<hostId>`) on first use (TOFU) and fails closed on a changed key (P2P refused, Legacy WSS continues). Cross-instance control plane (M8.2): setting `RB_REDIS_URL` enables a Redis Pub/Sub `ClusterBus` (`apps/server/src/cluster/cluster-bus.ts`, channel `RB_CLUSTER_CHANNEL`, default `rb:cluster`) that forwards `deliver` envelopes for relay/RTC signaling when the target socket is not local and broadcasts `session-revoke`; receivers re-validate `hostId`/`sessionId` against local connection metadata. Binary file frames stay local (sticky routing); to make that limitation visible instead of silent, a Redis-backed host-owner registry (`apps/server/src/cluster/host-owner.ts`, key `rb:host-owner:<hostId>`, TTL 90s, refreshed on heartbeat) lets any instance tell "host offline" from "host connected elsewhere" — proxy routes answer 503 `HOST_ON_OTHER_INSTANCE` vs 502 `HOST_OFFLINE`, and a client upload chunk that cannot be forwarded gets `RESP_UPLOAD_ERROR` with code `HOST_UNAVAILABLE` instead of hanging until timeout. Multi-region TURN (M8.4): `TURN_REGIONS` JSON `[{id,urls,sharedSecret}]` plus optional `TURN_DEFAULT_REGION`; `GET /api/v1/network/ice-config?region=` selects a region (unknown falls back to default/first and returns the actual `region`), desktop sends `RTC_TURN_REGION`, web `NEXT_PUBLIC_RTC_TURN_REGION`. Ops overview (M8.5): Host- or client-authenticated `GET /api/v1/metrics/overview` returns connections, active sessions, active transfers, the RTC snapshot and effective limits; the web settings page shows a service status section. P2P tuning (M8.6): `RB_P2P_CHUNK_SIZE` / `NEXT_PUBLIC_RTC_P2P_CHUNK_SIZE` (16 KiB–1 MiB, capped by DataChannel maxMessageSize); transports track `bufferedAmountMaxObserved`. Peer lifecycle (phase 4): `packages/shared/src/peer-state.ts` defines one state machine (`idle/negotiating/checking/connected/degraded/restarting/failed/closed`) plus a closed failure-code list (`RELAY_POLICY_NO_TURN`, `TURN_CREDENTIAL_EXPIRED`, `TURN_REGION_UNAVAILABLE`, `TURN_UNAVAILABLE`, `ICE_FAILED`, `CONTROL_DEGRADED`, `RESTART_FAILED`, …); both PeerManagers drive it and expose `getPeerState()`, so Host and browser report the same state for the same connection. `RTC_SIGNAL` carries optional `peerGeneration`/`signalSeq` (late signals from an older generation are dropped on both ends) and restart is a handshake — `restart` → `restart-accepted {nextGeneration}` → new-generation offer → `restart-complete {selectedPath}` or `restart-failed {code, retryAfterMs, fallbackAllowed}` — because libdatachannel can only rebuild the peer, not ICE-restart it. A brief control-plane loss keeps established peers for a grace window (desktop `handleControlClosed`, web `degradeWebPeerSession`, both 15 s) instead of tearing down an in-flight transfer. Rollout: `RTC_KILL_SWITCH` / `RTC_ROLLOUT_PERCENT` (`apps/server/src/rtc/rollout.ts`, stable sha256 buckets per identity) decide per session whether P2P is offered; the verdict rides along in `IceConfigData.p2pEnabled`/`cohort` and both clients honour it (`isHostP2pEnabled`, `p2pAllowed`). Tooling: `scripts/sqlite-backup-drill.cjs` (online `VACUUM INTO` backup + restore drill; `--source/--out` for a real database), `scripts/check-native-modules.cjs` (loads node-datachannel, better-sqlite3, `@node-rs/bcrypt`). Design and assessment docs: `docs/implementation/Next-Gen-M8-Design.md`, `Next-Gen-M8-Postgres-Assessment.md`, `Next-Gen-M8-Compatibility.md`.

---

## Key Directories

### packages/shared/src
```
  index.ts                public barrel export
  ws-types.ts             WS message type enums (WSMessageType) + payload interfaces + TransferState enum
  ws-types-preview.ts     commented-out scratch; not exported (preview types live in ws-types.ts)
  file-tunnel-codec.ts    binary frame encode/decode (version, flags, transferId, seq)
  security.ts             path allowlist/blocklist validation, PIN generation, JWT/RATE_LIMIT config
  api-types.ts            REST DTOs (ApiResponse<T> envelope)
  file-utils.ts           file-category + size helpers
  ui-fonts.ts             shared font constants
  security-log-ui.ts      security log UI formatting helpers
  message-status-ui.ts    cross-app message status labels/hints (desktop minimum states + web delivery receipts)
  telemetry.ts            scrubbed TelemetrySample/TelemetryCorrelation + buildTelemetryCorrelation
                          (shared by both reporters and scrubTelemetrySample) + isTelemetryEnabled + sampler
  peer-state.ts           PeerLifecycle state machine + PeerSessionSnapshot shared by both PeerManagers
  file-signature.ts       magic-byte table + checkExtensionContent / looksLikePdf
  protocol/               V2: runtime WS-message validators (schemas.ts) + typed errors (errors.ts) + range validation
  transfer/               V2: TransferRecord model, ITransferManager interface, BaseTransferManager;
                          transport/transport.ts: TransferTransport contract + BaseTransferTransport;
                          transfer/p2p-frame-codec.ts: browser-neutral Uint8Array DataChannel frames;
                          transfer/frame-v2.ts: versioned v2 frames (magic 'RB', CRC32C, manifest/ack);
                          transfer/identity.ts: TransferIdentityV2/ManifestV2/AckV2 + validators + error codes;
                          transfer/receiver.ts + sender.ts: seq/offset/generation checks, credit window;
                          transfer/flow-control.ts: BufferedAmountGate high/low watermark;
                          transfer/session.ts: unified TransferSession state machine across paths;
                          transfer/compat.ts: v1/v2 detection, negotiation, compatibility matrix
```

### apps/server/src
```
  index.ts                Fastify bootstrap, plugin/route registration, /health, graceful shutdown
  routes/                 auth, hosts, messages, security-logs, proxy, network (ICE/TURN), metrics (overview) under /api/v1
  rtc/                    ice-config (TURN REST credentials, region selection, policy, fail-closed checks),
                          credential-quota (issuance limits), metrics (path/TURN/failure aggregates)
  cluster/                cluster-bus (optional Redis Pub/Sub cross-instance control plane),
                          cluster-router (local delivery with hostId/sessionId re-validation, session revoke)
  metrics/                overview (connections/sessions/transfers/rtc/limits aggregation)
  config/                 session-limits (per-host/per-client active session caps)
  instance.ts             INSTANCE_ID (RB_INSTANCE_ID or random)
  ws/                     handler (WS lifecycle + dual auth), relay (routing + clientId/sessionId injection),
                          connection-registry (in-memory room state), file-tunnel (Transfer Engine state machine),
                          rtc-signaling (session-scoped RTC_SIGNAL broker + quotas),
                          pending-requests (server-initiated CMD→RESP correlation), tickets (30s single-use)
  db/                     schema.ts (Drizzle: hosts, sessions, messages, security_logs), client.ts (init, retention)
  utils/                  pin (bcrypt + HMAC index), jwt (sign/verify), secrets (startup validation), logger (pino), cors
```

### apps/web/src
```
  app/                    Next.js App Router pages (dashboard, preview, files, messages, security, settings)
  store/app-store.ts      Zustand store (AppState) — central client state machine (the only store)
  hooks/useWebSocket.ts   WS manager singleton (ticket connect, 401→refresh→retry, close-code handling)
  hooks/useFileStream.ts  full-page preview via /proxy/preview (cookie auth; no second WS)
  hooks/usePreview.ts     file preview via proxy Blob URL (Range for >50MB)
  lib/api.ts              axios REST client (withCredentials, 401 deduped refresh)
  lib/download-manager.ts download state machine (sole RESP_DOWNLOAD_* consumer; P2P → Relay HTTP fallback)
  lib/download/           Source Router (P2P vs /proxy/resource, Range/If-Range) + streaming/Blob sinks
  lib/peer/               BrowserPeerManager, P2pTransferClient, WebPeerSession, DataChannel transport, ICE config
  lib/preview-render-mode.ts  which categories render inline in the modal vs. need the /preview page
  lib/transfer-view.ts    transfer rows derived from app-store state (TransferCenter)
  lib/logger.ts           thin console wrapper
  lib/env.ts              environment variable validation
  components/             FileList (search/filter/sort/paginate via lib/file-browser-view), TransferCenter, Breadcrumb, previews/, ui/
```

### apps/desktop/src
```
  main/index.ts           Electron bootstrap, IPC registration, tray, file server, updater
  main/window.ts          BrowserWindow management (sandbox:true, CSP via onHeadersReceived)
  main/token-rotator.ts   automatic host JWT rotation (≤30d remaining)
  main/tray.ts            system tray management
  main/ws-client/         relay WS client (client.ts, handlers.ts, dir-handlers.ts, file-tunnel.ts)
  main/file-server/       local Fastify file server (127.0.0.1) + token manager
  main/security/          path-guard.ts (symlink resolution, blacklist→whitelist, recursive permission), audit-logger.ts
  main/db/                better-sqlite3 client (allowed_directories, connected_clients, download_tokens, local_messages, access_logs, transfers)
  main/config/            electron-store configuration (safeStorage-encrypted secrets)
  main/local-relay.ts     optional local relay runner (opt-in only; utilityProcess.fork / spawn node; runtime probe)
  main/transfer/          transport-neutral Host disk I/O: file-stream (Range read loop), upload-writer,
                          open-download (DownloadToken/PathGuard/TOCTOU), p2p-download-auth (one-time handles),
                          journal (transfers table: durable_offset recovery points), checkpoint
                          (byte/time checkpoint policy), journal-instance (process singleton)
  main/peer/              node-datachannel PeerManager (rb-file-v1, signaling wiring, ICE config,
                          selected-candidate diagnostics), dynamic ICE/TURN client,
                          P2P transfer manager (download/upload over DataChannel, pause/stop), DataChannel transport
  main/updater.ts         electron-updater (GitHub Releases)
  main/ipc/               auth, dirs, clients, messages, settings handlers
  preload/index.ts        contextBridge-exposed IPC (~40 invoke channels + 9 event:* push channels)
  renderer/               React UI (pages, App.tsx, theme, styles)
```

---

## Development Commands

```bash
# Bootstrap (one-time)
bash scripts/setup.sh                   # pnpm install + build shared

# Env setup
cp apps/server/.env.example apps/server/.env
# edit .env: JWT_SECRET, JWT_REFRESH_SECRET (openssl rand -base64 48 ×2), ALLOWED_ORIGINS

# Dev (hot reload all)
pnpm dev                                # relay :3002, web :3000, Electron window
pnpm --filter @remotebridge/server dev  # relay only
pnpm --filter @remotebridge/web dev     # web only
pnpm --filter @remotebridge/desktop dev # desktop only

# Build
pnpm build                              # turbo build (all)
pnpm --filter @remotebridge/shared build  # needed after shared edits

# Lint
pnpm lint
```

### Desktop native module note

`better-sqlite3` v13 is N-API-based and ships prebuilds for Node and Electron, so no per-runtime rebuild or `.cache` binary is required. `apps/desktop/scripts/bundle-relay.mjs` copies the host platform's prebuild into the local relay bundle. The root `pnpm.neverBuiltDependencies` entry skips the implicit `node-gyp rebuild` that pnpm would otherwise trigger from `binding.gyp`; if a platform has no prebuild, remove that entry and ensure a compiler toolchain is installed.

---

## Testing & QA

Vitest 5 across all four packages. No turbo test pipeline — run per-package:

```bash
# Per-package
pnpm --filter @remotebridge/shared test
pnpm --filter @remotebridge/server test      # auto-spawns relay on :3099 via test/global-setup.ts
pnpm --filter @remotebridge/web test         # happy-dom env
pnpm --filter @remotebridge/desktop test

# Watch mode
pnpm --filter @remotebridge/<pkg> test:watch
```

### Server test infrastructure

- `apps/server/test/global-setup.ts` — reuses an existing healthy relay on `:3099` (e.g. dev instance), else spawns `tsx src/index.ts` with temp `RB_DATA_DIR` and raised rate limits (`RL_REGISTER_MAX=100`, `RL_AUTH_MAX=100`); tears down on exit with Windows-aware retry (5× for ENOTEMPTY)
- `apps/server/test/helpers.ts` — `post()`, `postWithCookies()`, `openWs()`, `createSession()` (register→pin→connect), `waitForMessage()`, `waitForClose()`
- Server tests use **ordered** `it()` blocks with file-level mutable state (intentional, not concurrent)
- `rate-limit.test.ts`, `proxy-ratelimit.test.ts`, `session-lifetime.test.ts`, `startup-secrets.test.ts` spawn their **own isolated relay** on a free port for real limit testing

### Desktop test patterns

- `vi.hoisted(() => ({...}))` + `var` for module-level mutable mock state (survives `vi.mock` hoisting)
- Mocks relay client, db, electron `getPath`, path-guard, token-manager, logger
- `skipIf` for platform-specific tests (symlink needs Windows elevation/Dev Mode)

### Web test patterns

- `vi.mock` for `@/lib/api`, `@/store/app-store`, `@/lib/download-manager`, `sonner`
- Custom `MockWebSocket` class; `vi.stubGlobal('WebSocket', ...)`
- `vi.useFakeTimers()` + `advanceTimersByTimeAsync` for backoff tests

### Coverage

Coverage gates: **shared** (v8: statements 80, branches 75, functions 85, lines 80), **desktop** (62/52/52/64) and **web** (44/38/42/45) are enforced by their vitest configs, and CI runs coverage for all three (shared via `vitest run --coverage`). Vitest 5 uses AST-aware V8 remapping, so these thresholds are calibrated to the post-v4 measurement; `coverage.include` is intentionally omitted so only files imported by tests count. **server** has no coverage gate because its suite spawns the relay in a child process, so vitest cannot attribute the served routes/handler to the test process; the file-tunnel, registries, pending requests and utilities are unit-tested directly.

|server|e2e, relay-roundtrip, session-flows (incl. If-Range 200/206), message-outbox-ws, health (incl. cluster block), rate-limit, auth-cookie, startup-secrets, security-logs, messages-auth, host-token-refresh, pin-race, pin-hmac-bench, cors-whitelist, clientid-validation, proxy-ratelimit, session-lifetime, file-tunnel-lifecycle, file-tunnel-chaos, relay-upload-backpressure, soak-backpressure (opt-in), refresh-rotation, refresh-rotation-flow|298 (+1 skipped soak)|
|web|useWebSocket (reconnect, revoke, backoff), api-interceptor, app-store-disconnect, download-manager, transfer-view, preview-stream, preview-threshold, use-file-stream (StrictMode retry), doc-viewer-windowing, file-browser-view, file-selection, upload-negotiation, upload-plan, file-hash, upload-retry, upload-resume-store, send-backpressure, share-file, doc-viewer-markdown, tailwind-merge, MessagesPage browser|397|
|desktop|file-server, handlers, path-guard, path-guard-v2, path-guard-symlink, upload-atomic, upload-streaming, upload-quota, upload-conflicts, upload-integrity, upload-resume, upload-restart-resume, range-validation, token-manager, file-tunnel, audit-log|162|
|shared|security, file-tunnel-codec, file-utils, protocol-schemas (V2), range-validation (V2), transfer-manager, transfer-manager-property, sha256|232|

Recent fixes covered by tests: PIN atomic consumption (`pin-race.test.ts`), CORS whitelist (`cors-whitelist.test.ts`), upload quota enforcement (`upload-quota.test.ts`), path-guard symlink resolution (`path-guard-symlink.test.ts`), proxy rate limiting (`proxy-ratelimit.test.ts`), clientid validation (`clientid-validation.test.ts`), session lifetime expiry (`session-lifetime.test.ts`).

### Browser tests (Playwright + axe-core)

`pnpm test:e2e` runs five specs in real Chromium against a `next dev` started by
Playwright's `webServer` (no backend needed; the desktop renderer spec serves its
built assets from a virtual origin instead):

- `e2e/a11y-smoke.spec.ts` — axe-core `wcag2a`/`wcag2aa` violations at
  critical/serious impact on the connect, dashboard and privacy pages, Tab-only
  reachability of the connect page, and dark/light screenshot baselines
  (`e2e/a11y-smoke.spec.ts-snapshots/`, platform-suffixed). Along with
  `desktop-renderer-a11y.spec.ts` these are the only places colour contrast is
  verified — happy-dom cannot compute rendered pixels.
- `e2e/desktop-renderer-a11y.spec.ts` — loads the built
  `apps/desktop/dist/renderer` (run `pnpm --filter @remotebridge/desktop build`
  first) in real Chromium with a mocked `window.electronAPI` (fixture in
  `e2e/desktop-renderer-fixture.ts`). Covers both themes' axe scans and keyboard
  flows for host status, shared directories, clients/activity logs, the revoke
  confirm dialog, messages, security logs, settings sections, first-launch guide
  and update banner. IPC is mocked, so this does not replace real main-process
  integration checks.
- `e2e/dashboard-flows.spec.ts` — message outbox delivery states
  (待发送→已保存→已送达), inbound `MSG_DELIVERED` acknowledgement, scroll
  stickiness when the user scrolled up, the download-staging settings panel, and
  mobile drawer keyboard access (Escape closes, focus returns to the hamburger).
- `e2e/preview-flows.spec.ts` — ranged streaming decision for video/PDF
  (`<video src>` points at the proxy, probe is `bytes=0-0`), whole-file fallback
  when the proxy ignores Range, keyboard operation of the video progress/volume
  sliders, `DocViewer` line windowing for a 200k-line file on `/preview`, and
  `TextViewer` windowing inside the dashboard modal. The modal case asserts the
  scroller's `clientHeight` is the viewport height rather than the content
  height — the modal is only `max-h`-constrained, so a percentage-height
  (`h-full`) descendant resolves to the content height and windowing silently
  renders the whole file.
- `e2e/file-list-perf.spec.ts` — large-directory rendering/paging timing guard
  (50/200/1000/5000 entries) and pagination keyboard focus retention.

The flow specs stub the relay entirely with `page.route` + `page.routeWebSocket`
(shared helpers in `e2e/support.ts`), so they drive state transitions
deterministically; cross-origin mocked responses must echo CORS headers or the
browser still fails them. Real relay+host chains are covered by `scripts/`.
`pnpm test:e2e:update` regenerates the screenshot baselines; `test-results/` and
`playwright-report/` are gitignored. On machines where Playwright's bundled
Chromium cannot be downloaded, set `E2E_CHANNEL=chrome` to run on system Chrome
(baselines still assume the bundled build).

CI runs these specs in the `test-e2e` job after building shared and desktop
renderer with `--grep-invert @visual-baseline`: the screenshot baselines are
platform-suffixed and only the win32 set is committed, so Linux has nothing to
compare against and that one case is excluded by tag. Everything else
(interaction flows, axe) runs on every push.

### Backpressure soak (opt-in)

`test/soak-backpressure.test.ts` is skipped unless `RB_SOAK=1`. Each cycle pauses a fake Host's socket, streams 256 KB upload frames until the relay enforces its 8 MB host buffer (client closed with 4008/4009), then samples `/health.memory`. Run:

```bash
RB_SOAK=1 RB_SOAK_CYCLES=50 pnpm --filter @remotebridge/server exec vitest run test/soak-backpressure.test.ts
```

A local 50-cycle run grew relay RSS from 83.4 MB to 118.2 MB (bounded, not 8 MB × cycles).
---

## Code Conventions & Patterns

### Shared package is the contract

- `@remotebridge/shared` is imported by server, web, and desktop. Edit it first, then `pnpm --filter @remotebridge/shared build` before other packages see changes.
- WS message types live in `ws-types.ts`; extend the `WSMessageType` enum rather than ad-hoc strings.
- Binary frame changes must follow `file-tunnel-codec.ts` version/flags scheme (ADR-004).
- **Protocol validation (V2):** every `WSMessageType` has a registered validator; `validateMessage(raw, senderRole)` fail-closes on unregistered types, enforces field/length/range limits, and rejects wrong-direction sends via `MESSAGE_DIRECTION`. When adding a message type, add both a validator and a direction entry. Never use `payload: any` — use typed payloads from `ws-types.ts`.
- **Range validation (V2):** use shared `parseRangeHeader()` + `validateRangeAgainstSize()` for all Range header parsing; never silently clamp unsatisfiable ranges — return 416.
- **Conditional resume (V2):** download-ready payloads carry the host's strong `etag`/`lastModified` (built with `buildFileEtag()`); resumed requests send `If-Range`, and the relay/file server must ignore Range when `shouldHonorIfRange()` cannot prove the file identity is unchanged. The web download manager checks received bytes against the declared total and must never save or mark complete a truncated stream.

### Server (Fastify + Drizzle)

- Routes are plugin functions registered under `/api/v1`. Each route file exports a single `async (app) =>` function.
- Rate limiting: `@fastify/rate-limit` with `global: false`, per-route overrides from shared `RATE_LIMIT_CONFIG`.
- Logging: pino via `utils/logger.ts` — **no** `console.*` (ADR `observability-logging-design.md`).
- JWT: `utils/jwt.ts` signs/verifies; `utils/secrets.ts` validates strength at startup in production (≥32 chars, non-default, independent, non-derived).
- File proxy uses `reply.hijack()` for raw streaming; manual CORS headers via `corsHeadersFor()`. CORS exposes `Content-Range`/`ETag`/`Last-Modified` and allows `If-Range` (needed by browser resume) — keep `CORS_OPTIONS.exposedHeaders` and `corsHeadersFor()` in sync.
- **Routing contract:** relay injects `clientId`/`sessionId`/`messageId` into payloads; hosts MUST echo `clientId`/`sessionId` back (withRouting helper) or responses cannot be routed. Host→Client delivery must use `relayToClientFromHost()` so a Host can only reach clients bound to its own room.
- **Opaque resource grants:** create via `resourceRegistry.create()`, access via `consume(resourceId, clientId, sessionId)` only. Downloads are single-use, previews have bounded reuse, and grants are invalidated on session revoke / host or client disconnect. Do not reintroduce `resolve()`-then-use for access paths.
- **Non-fatal fire-and-forget:** message persistence, audit logs, and toast triggers use `void promise.catch(log)` — persistence failure never blocks relay routing.
- RESP_FILE_* must never be relayed to clients; binary frames from hosts must never be forwarded raw.

### Web (Next.js 16 + Zustand)

- State: a single Zustand store, `useAppStore` in `store/app-store.ts` (the former `store/slices/` and duplicate top-level stores were removed in 64e8f27). WS manager is a separate module singleton (`hooks/useWebSocket.ts`). The transfer center (`components/TransferCenter.tsx`) renders `buildTransferRows()` (`lib/transfer-view.ts`) from live `activeDownloads` and upload message status.
- Upload UX: file selection opens `components/UploadDialog.tsx`; it loads Host upload directories and same-name prechecks through `lib/upload-negotiation.ts` (request/response promise maps with 5s timeouts), and `lib/upload-plan.ts` decides which files to send/skip. Progress comes from `RESP_UPLOAD_PROGRESS` (host-confirmed bytes), never from local send counters.
- StrictMode-safe: WS connect must collapse concurrent calls via `connectPromise` dedup.
- **Preview security (V2):** active content (html/htm/xhtml/svg) must be forced to attachment (`Content-Disposition: attachment; application/octet-stream`), never inline preview. All preview/download responses include `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. Preview responses add `Content-Security-Policy: sandbox`.
- No `middleware.ts` — security headers centralized in `next.config.mjs` via `headers()`.
- **Lint/build toolchain:** Next.js 16 removed `next lint`; `apps/web` uses ESLint 10 flat config (`eslint.config.mjs`) via `eslint src`. Dev/build use Turbopack (Next 16 default); the former webpack fallback for `@remotebridge/shared` was removed — web imports only browser-safe re-exports, and Turbopack fails the build if a client module starts depending on the Node-only `security` module (split a browser entry or add `turbopack.resolveAlias` if that becomes necessary). The renderer runs React 19.3; the three desktop UI primitives still use `forwardRef` (supported in React 19; migrating to ref-as-prop is a separate task).
- **File browser:** `components/FileList.tsx` uses `lib/file-browser-view.ts` (dir-first, natural sort, filters, 200/page) and `lib/file-selection.ts` for multi-select bulk download (files only, max 20, one real `requestDownload` per file). Selection resets on directory change/listing refresh.
- **PWA:** `src/app/manifest.ts` + `public/icons/*` + `public/sw.js`; the service worker caches only same-origin `/_next/static/` and `/icons/` and must never cache `/api/*`, `/proxy/*`, HTML/RSC or cross-origin responses. Registration is production-only (`lib/pwa.ts`, `components/PwaRegistration.tsx`); `store.disconnect()` clears CacheStorage and aborts active downloads.
- **Web Share:** only for the file the user explicitly opened in `FilePreview`, capped at `SHARE_MAX_BYTES` (25 MB), excluded for partial previews; `lib/share-file.ts` treats AbortError as cancellation, not failure.
- **Mobile layout:** use `h-dvh` (not `h-screen`) for app shells/full-page preview; preview toolbar labels collapse to icons on small screens.

### Desktop (Electron 45 + electron-vite 6)

- Main/renderer/preload split. `better-sqlite3` v13 uses N-API prebuilds, so no Electron-specific path hook or first-import shim is needed.
- **Path TOCTOU:** open the file first, call `validatePathTOCTOU(fd, allowedDirs)`, then read from the same handle. Full fd→path revalidation is Linux-only; Windows/macOS perform handle-type checks only (documented limitation, do not claim full protection).
- **Uploads:** temp files are created inside the destination directory with Host-generated names (`flags: 'wx'`, mode 0600) so rename is atomic; never build temp paths from client-supplied `uploadId`. Orphan `.rb-upload-*.part` files are swept at startup. Same-name policy is enforced at `UPLOAD_START` (skip fast-fail) and again at finalize; overwrite uses rename-replace and falls back to copyFile, preserving the temp file (`preserveTemp`) if commit fails. Optional SHA-256 is accumulated in seq order over bytes actually written and verified after the stream closes but before any rename; mismatch unlinks the temp file and never touches the destination. Resumable uploads retain the temp file for at most 10 minutes after disconnect (10 paused uploads max), only resume for the same clientId+sessionId, re-stat the file against the recorded byte count, and rebuild the hash before appending; cancel/session revoke deletes paused files immediately. Sidecars are mode 0600, validated on load (basename-only temp path, known categories/policy, digest shape), and deleted together with the temp file.
- IPC: handlers registered in `main/ipc/*`, exposed to renderer through `preload/index.ts` `contextBridge`.
- IPC invoke channels namespaced `domain:action` (auth:, dirs:, clients:, messages:, settings:, relay-local:, updater:, system:, host:, upload:, logs:, notification:, relay:).
- Push channels `event:*` (client-joined/left, connection-status, new-message, session-revoked, file-received, update-status, local-relay-status/log). Preload auto-cleans listeners before re-subscribing.
- Auto-updater: `electron-updater` against GitHub Releases (`main/updater.ts`).
- Local relay (optional, advanced): not included in default desktop packages or the default release flow. Only `package:*:local-relay` runs `apps/desktop/scripts/bundle-relay.mjs` (esbuild → single CJS under `resources/relay`, overridable with `RB_RELAY_BUNDLE_OUT`) and electron-builder's opt-in `electron-builder.local-relay.config.js`. `local-relay.ts` is auto-started only when `localRelayAutoStart` is true (explicit opt-in) and the runtime is present; `getLocalRelayState().available` reports runtime presence, and `scripts/assert-package-excludes-relay.mjs` (CI `relay-packaging-assert`) guards that the default package omits relay artifacts. Legacy local-mode configs are migrated once to `localRelayAutoStart = true` (`config/local-relay-migration.ts`).

### Cross-cutting

- **Path validation (defense in depth, 3 layers):** (1) shared `validateDirectoryRequest` (platform-correct path semantics); (2) desktop `path-guard.ts` adds `realpathSync` symlink resolution + longest-match recursive permission; (3) every file-serving surface re-validates against the CURRENT whitelist — tokens are never trusted alone. Blacklist beats whitelist.
- **Error handling:** server uses Fastify error replies; desktop wraps and surfaces via IPC; web surfaces via `sonner` toasts + store error state. Protocol errors (`protocol/errors.ts`) are typed (InvalidEnvelopeError, InvalidPayloadError, InvalidBinaryFrameError) — treat as malformed input, never crash the socket.
- **Logging:** server=pino, desktop=electron-log, web=thin console wrapper (`lib/logger.ts`).
- **Tokens/credentials** never in URLs, response bodies (cookie path), or JS-readable storage.
- Comments and user-facing messages are predominantly Chinese; code identifiers are English.

---

## Important Files

|File|Purpose|
|---|---|
|`packages/shared/src/ws-types.ts`|Single source of truth for all WS message types|
|`packages/shared/src/file-tunnel-codec.ts`|Binary frame wire format|
|`packages/shared/src/security.ts`|Path allowlist/blocklist, PIN gen, JWT/RATE_LIMIT config|
|`packages/shared/src/protocol/schemas.ts`|V2: runtime WS-message validators (validateMessage, validatePayload)|
|`packages/shared/src/protocol/errors.ts`|V2: typed protocol errors (ProtocolError, InvalidEnvelopeError, InvalidPayloadError)|
|`packages/shared/src/transfer/model.ts`|V2: TransferRecord, ITransferManager, TransferEvent, defaults|
|`packages/shared/src/transfer/manager.ts`|V2: BaseTransferManager reference state machine|
|`packages/shared/src/transfer/frame-v2.ts`|Versioned v2 frames (magic `RB`, CRC32C, manifest/ack, fail-closed length checks)|
|`packages/shared/src/transfer/identity.ts`|TransferIdentityV2 / ManifestV2 / AckV2 validators + wire error codes|
|`packages/shared/src/transfer/receiver.ts`|Receiver state machine: seq/offset/generation checks, duplicate-idempotent, graded ACKs|
|`packages/shared/src/transfer/sender.ts`|Sender window: credit + maxInFlightBytes, ACK-driven progress|
|`packages/shared/src/transfer/session.ts`|TransferSession: one state machine for P2P / WSS / HTTP Range, fallback keeps durable offset|
|`packages/shared/src/transfer/compat.ts`|v1/v2 frame detection, version negotiation, compatibility matrix|
|`apps/desktop/src/main/transfer/journal.ts`|Transfer Journal over local SQLite (`transfers` table), durable_offset checkpoints|
|`apps/server/src/ws/transfer-registry.ts`|V2: Transfer Engine registry (begin/cancel/endFileTransfer, state machine, sequence/byte integrity)|
|`apps/server/src/ws/file-tunnel.ts`|V2: download tunnel framing; drives the transfer registry|
|`apps/server/src/ws/connection-registry.ts`|In-memory room state (4 Maps + WeakMap meta)|
|`apps/server/src/ws/handler.ts`|WS lifecycle, dual auth (ticket/JWT), heartbeat, message routing|
|`apps/server/src/ws/relay.ts`|Routing layer (clientId/sessionId/messageId injection)|
|`apps/desktop/src/main/ws-client/file-tunnel.ts`|V2: Host file tunnel with per-transfer AbortController cancellation|
|`apps/desktop/src/main/security/path-guard.ts`|Host-side validatePath (symlink resolution, blacklist→whitelist)|
|`apps/desktop/src/main/file-server/server.ts`|Local Fastify file server (127.0.0.1) with token auth|
|`apps/server/src/routes/auth.ts`|PIN, register, connect, refresh, WS ticket, host-token-refresh|
|`apps/server/src/routes/proxy.ts`|File download/preview proxy + tunnel streaming (reply.hijack)|
|`apps/server/src/routes/network.ts`|ICE config + short-lived TURN credentials (authenticated, rate-limited)|
|`apps/server/src/rtc/metrics.ts`|RTC path/TURN/failure aggregates + alert thresholds|
|`apps/server/src/db/schema.ts`|Drizzle schema (hosts, sessions, messages, security_logs)|
|`apps/web/src/store/app-store.ts`|Central client state machine (monolith)|
|`apps/web/src/hooks/useWebSocket.ts`|WS connection manager (reconnect, revoke, backoff, ticket auth)|
|`apps/desktop/src/main/index.ts`|Electron bootstrap + IPC registration|
|`apps/desktop/src/main/local-relay.ts`|Optional local relay lifecycle (utilityProcess.fork / spawn; opt-in, runtime probe)|
|`apps/desktop/src/preload/index.ts`|contextBridge IPC (~40 invoke + 9 event channels)|
|`apps/desktop/electron.vite.config.ts`|Build config (native module externals, CJS interop, pre-bundle shared)|
|`apps/web/next.config.mjs`|Security headers (CSP, X-Frame-Options, etc.), standalone output, webpack fallbacks|
|`.github/workflows/ci.yml`|CI: build → typecheck → lint → test (windows matrix for desktop path-guard)|
|`docker-compose.yml`|server + web + Caddy (auto TLS via `DOMAIN`), ADR-005 replicas:1 guard|
|`apps/desktop/electron-builder.config.js`|Installer config (win/mac/linux), GitHub publish|

---

## Runtime / Tooling Preferences

- **Node:** `engines` >= 22.12.0; CI and Docker run **Node 22 LTS** (`.nvmrc` 22.23.5), including the Windows desktop job. Electron 45 embeds Node 24; `better-sqlite3` 12.11.1 ships Node 22 Windows prebuilds, and the release workflow compiles the Electron ABI binary with `@electron/rebuild` 4.
- **TypeScript:** 6.0.x across the workspace. `tsconfig.base.json` sets `types: ["node"]` (TS 6 no longer auto-includes `@types`); shared/server use `moduleResolution: bundler`; the server app disables declaration emit. TypeScript 7 is probe-only until `@typescript-eslint` stable supports it (8.74 peer `<6.1.0` and a runtime rejection); see `tests/typescript-7-probe.md`.
- **Tailwind CSS:** 4.3.5 in web and desktop, CSS-first theme in each `globals.css` (`@theme inline`) with explicit `@source` for `packages/shared/src`. Web keeps the v3 radius mapping and sRGB gradients; desktop bridges runtime radii via `--app-radius-*` (so `rounded-sm` stays 8px). `tailwind.config.ts` and `autoprefixer` are gone; `divide-y` is replaced with v3-style `[&>*+*]:border-t` in list containers to keep row heights identical.
- **Pending major upgrades:** pnpm 9 → 12 (supply-chain release-age policy, lockfile shape, build-script approvals; see `tests/pnpm-12-probe.md`), TypeScript 7 (blocked by typescript-eslint), and the items in `tests/dependency-majors-review.md` (framer-motion, zustand, lucide-react, vite, Fastify plugins, etc.). Do not mix these with UI or native-module changes.
- **Lint:** all four packages use ESLint 10 flat config (`eslint.config.mjs`); web lints with `eslint-config-next`, the other three with `@typescript-eslint` recommended. No legacy `.eslintrc`.
- **Package manager:** pnpm 9.1.0 (`packageManager` field) — do not use npm/yarn
- **Monorepo orchestration:** Turborepo 2.x (`turbo.json` uses `tasks`)
- **Build:** server/desktop use CommonJS output; web uses Next.js standalone output (Turbopack); shared must build before dependents
- **Runtime constraint:** `better-sqlite3` v13 is N-API-based and ships prebuilds for Node and Electron. The root `pnpm.neverBuiltDependencies` entry skips the implicit `node-gyp rebuild` triggered by `binding.gyp`; `apps/desktop/scripts/bundle-relay.mjs` copies the host platform's prebuild into the relay bundle.
- **Vite interop:** `electron.vite.config.ts` sets `externalizeDeps: false` because electron-vite 6 externalizes dependencies by default while this project packages only `dist/`; `ignoreDynamicRequires: true` keeps dynamic native-loading `require` calls alive; `optimizeDeps.include: ['@remotebridge/shared']` prevents ESM/CJS interop crashes in dev
- **electron-store:** 12.x is ESM-only and is bundled into the CJS main process by `externalizeDeps: false`. Do not mark it external or convert main to ESM for it. The config file name/location (`remotebridge-config.json` under Electron `userData`) and the field-level `safeStorage` `enc:` format must not change; old configs rely on the app's existing `Local State` key.
- **Shared CJS/ESM boundary:** every consumer needs special handling — server via workspace+CJS tsc, web via `transpilePackages` (Turbopack tree-shakes the unused Node-only `security` export), desktop via `optimizeDeps`+explicit `dist` alias. This is the most fragile part of the build.

### Environment variables

Server (`apps/server/.env`): `JWT_SECRET`, `JWT_REFRESH_SECRET` (required, ≥32 chars, non-default, independent, non-derived in production), `ALLOWED_ORIGINS`, `RELAY_PORT` (3002), `RELAY_HOST`, `RB_DATA_DIR`, `NODE_ENV` (production enforces secret strength), `RATE_LIMIT_MAX` (10), `RATE_LIMIT_WINDOW` (60000), `LOG_LEVEL`, `RB_INSTANCE_ID`, `RTC_SIGNALING_ENABLED` (default false), `RTC_SIGNAL_RATE_PER_MIN` (120), `RTC_SIGNAL_BURST` (30), `RTC_SIGNAL_MAX_CANDIDATES_PER_SESSION` (64), `ICE_STUN_URLS`, `ICE_TURN_URLS`, `TURN_SHARED_SECRET` (≥32 chars; required when TURN URLs are set), `TURN_CREDENTIAL_TTL_SECONDS` (600, clamped 60–3600), `TURN_CREDENTIAL_MAX_PER_HOUR` (30), `TURN_CREDENTIAL_GLOBAL_MAX_PER_MINUTE` (120), `ICE_POLICY` (`all`/`relay`), `RTC_FAILURE_ALERT_PCT` (50), `RTC_FAILURE_ALERT_MIN_SAMPLES` (20), `RTC_TURN_DAILY_BYTES_ALERT` (0 = off), `CONNECT_MAX_ACTIVE_SESSIONS_PER_HOST` (20), `CONNECT_MAX_ACTIVE_SESSIONS_PER_CLIENT` (5), `RB_REDIS_URL` (empty = single instance; set enables Redis Pub/Sub cluster bus), `RB_CLUSTER_CHANNEL` (`rb:cluster`), `TURN_REGIONS` (JSON array of `{id,urls,sharedSecret}`; overrides `ICE_TURN_URLS`/`TURN_SHARED_SECRET`), `TURN_DEFAULT_REGION`, `RTC_KILL_SWITCH` (1 = no P2P for any session), `RTC_ROLLOUT_PERCENT` (0–100, stable per-identity buckets; default 100).

Web (build-time, public): `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_WS_URL` — embedded at build, require rebuild to change; `NEXT_PUBLIC_RTC_ENABLED` (default false), `NEXT_PUBLIC_RTC_STUN_URLS` (supplemental STUN; TURN comes from `/network/ice-config`), `NEXT_PUBLIC_RTC_ICE_POLICY` (`all`/`relay`, can only tighten the server policy), `NEXT_PUBLIC_RTC_TURN_REGION` (optional requested TURN region), `NEXT_PUBLIC_RTC_P2P_CHUNK_SIZE` (optional P2P chunk bytes, clamped 16 KiB–1 MiB).

Desktop (runtime): `RELAY_URL`, `RELAY_API` (fallback ws/http://127.0.0.1:3002), `ELECTRON_RENDERER_URL` (dev), `LOG_LEVEL`, `RB_RTC_ENABLED` (default false), `RTC_STUN_URLS` (comma-separated stun:/stuns:; also a fallback when the ICE API fails), `RTC_ICE_POLICY` (`all`/`relay`), `RTC_TURN_URLS` + `RTC_TURN_USERNAME` + `RTC_TURN_PASSWORD` (static staging fallback only), `RTC_TURN_REGION` (optional requested TURN region), `RB_MAX_RTC_PEERS` (16), `RB_P2P_CHUNK_SIZE` (optional P2P chunk bytes, clamped 16 KiB–1 MiB), `REMOTEBRIDGE_CONNECT_API_URL`/`REMOTEBRIDGE_CONNECT_WS_URL`/`REMOTEBRIDGE_CONNECT_WEB_ORIGIN` (feature-gated Connect endpoints), `RB_DEFAULT_CONNECT_PROFILE` (fresh installs default to Connect when endpoints are valid).

---

## Design Decisions (ADRs)

Two accepted ADRs live in `docs/` (kept locally and untracked — `docs/` is in `.gitignore`):

- **ADR-004** — binary file-tunnel framing (no base64, versioned, backward-compatible via `isBinary` branch)
- **ADR-005** — in-memory single-instance room state (restart self-heals; single seam for future Redis; no horizontal scaling planned)

The earlier design docs (httpOnly cookie tokens, observability/logging, room-state consolidation, file-tunnel framing) were removed from the repo; `CHANGELOG.md` is the authority on what was implemented.

---

## Deploy

|Path|Method|
|---|---|
|**Docker Compose** (recommended)|`docker compose up -d` — server + web + Caddy (set `DOMAIN` for Let's Encrypt). ADR-005 `replicas:1` guard on server.|
|**Bare metal**|`bash scripts/deploy-server.sh` → `tsc` → systemd (`deploy/systemd/remotebridge-server.service`, `Restart=on-failure`)|
|**Desktop installers**|`pnpm --filter @remotebridge/desktop package:win` (also `:mac`, `:linux`) — default build has no local relay; `package:*:local-relay` bundles relay via `bundle-relay.mjs` and `electron-builder.local-relay.config.js` (opt-in)|

Health check: `GET /health` returns relay status, DB writability probe, per-table row counts, `instance_id`.

Auto-update: desktop checks GitHub Releases on startup (electron-updater).

Crash recovery: Docker `restart: unless-stopped` / systemd `Restart=on-failure` + exponential backoff reconnect (1s→30s) + HTTP Range resume.

Rollback: `git checkout <prior-tag>` → `docker compose build` → `docker compose up -d`.

---

## Docs & Runbooks

- `README.md` (Chinese) / `README.en.md` (English) — user-facing quick-start
- `docs/生产环境部署与使用指南.md` — **ops runbook**: VPS setup, crash recovery (§7.3), data retention (§7.4), health monitoring (§7.6), host JWT rotation (§7.7), ops cheatsheet (§8), FAQ (§9), security hardening (§10)
- `docs/使用说明书.md` — end-user manual
- `CHANGELOG.md` — developer-facing version history
- `docs/ADR-*.md` — architecture decision records (template: `docs/template.md`), local-only/untracked
- `.full-review/` — periodic repo-wide review reports (latest `05-final-report.md`, 86 findings across P0–P3)
- `release-notes/TEMPLATE.md` — release-notes writing standard

### Git 提交规则

  - commit message 中禁止包含任何 `Co-Authored-By` 署名（包括但不限于 Claude、Anthropic、noreply@anthropic.com 等任何 AI 相关署名）

  - 所有提交仅保留用户本人的 git 作者信息（`用户名 <邮箱>`）

  - 创建 PR 时同样不添加任何 AI 合作者信息

### 仓库管理硬性规则（永远不可违反）

  - **禁止修改公共仓库的可见性**：不得将任何公开（public）仓库切换为私有（private）或内部（internal），即使是为了清除 contributor 缓存、刷新索引或其他任何原因。此操作会导致 star 和 fork 数据永久丢失。

  - **禁止通过 `gh repo edit --visibility` 切换任何仓库的可见性**：除非用户明确要求且已书面确认接受丢失 star/fork 的后果。

  - **禁止通过其他任何手段（API、浏览器设置等）修改仓库可见性**：本规则覆盖所有可能的可见性修改方式。
