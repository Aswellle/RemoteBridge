#!/usr/bin/env node
/**
 * M5 传输完整性 spike：P2P 授权句柄、Range 续传、上传中断回退。
 *
 * - 真实 Chromium BrowserPeerManager / P2pTransferClient；
 * - 真实 Desktop PeerManager / P2pTransferManager（node-datachannel）；
 * - 真实 Relay 控制面（RTC_SIGNAL / P2P 控制消息 / WS 二进制转发）；
 * - 下载 1：一次性 p2pHandle 授权，300 KB 全量 SHA-256 校验；
 * - 下载 2：同一文件从 120 KB 处 Range 续传，尾部 SHA-256 校验；
 * - 上传：Host 在约 100 KB 处切断 DataChannel → 浏览器 CMD_P2P_UPLOAD_STOP
 *   取得 Host 已确认 offset → 剩余字节经 WS 二进制帧续传 → Host 校验整文件 SHA-256。
 *
 * Host 侧 openDownload / 上传 sink 仍是脚本本地实现；PathGuard/TOCTOU/
 * 上传处理器（临时文件、hash、quota、原子 rename）由单元测试覆盖。
 */
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');
const { WebSocket } = require('ws');
const { chromium } = require('playwright');

function requireFromDesktop(name) {
  return createRequire(path.join(__dirname, '..', 'apps', 'desktop', 'package.json'))(name);
}

const ROOT = path.resolve(__dirname, '..');
const SHIM = path.join(__dirname, 'peer-spike-shared.ts');
const DESKTOP_PEER = path.join(ROOT, 'apps', 'desktop', 'src', 'main', 'peer', 'peer-manager.ts');
const DESKTOP_P2P = path.join(ROOT, 'apps', 'desktop', 'src', 'main', 'peer', 'p2p-transfer.ts');
const DESKTOP_AUTH = path.join(ROOT, 'apps', 'desktop', 'src', 'main', 'transfer', 'p2p-download-auth.ts');
const WEB_PEER = path.join(ROOT, 'apps', 'web', 'src', 'lib', 'peer', 'peer-manager.ts');
const WEB_P2P = path.join(ROOT, 'apps', 'web', 'src', 'lib', 'peer', 'p2p-transfer.ts');
const ndc = requireFromDesktop('node-datachannel');
if (process.env.TURN_DEBUG === '1') {
  ndc.initLogger('Debug', (level, message) => console.log('[ndc]', level, message));
}
const { build } = requireFromDesktop('esbuild');
const { decodeUploadChunkFrame } = requireFromDesktop('@remotebridge/shared');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 可选 TURN：设置 TURN_URLS + (TURN_USERNAME/TURN_PASSWORD 或 TURN_SHARED_SECRET)
 * 后，两端强制 relay-only，完整文件传输必须经 TURN 完成。
 */
function parseTurnServer(raw, username, password) {
  const secure = raw.toLowerCase().startsWith('turns:');
  if (!secure && !raw.toLowerCase().startsWith('turn:')) return null;
  const withoutScheme = raw.slice(raw.indexOf(':') + 1);
  const [authority, query = ''] = withoutScheme.split('?', 2);
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(authority);
  if (!match) return null;
  const hostname = match[1].replace(/^\[|\]$/g, '');
  const port = match[2] ? Number(match[2]) : (secure ? 5349 : 3478);
  const transport = new URLSearchParams(query).get('transport')?.toLowerCase();
  return {
    hostname,
    port,
    relayType: secure ? 'TurnTls' : transport === 'tcp' ? 'TurnTcp' : 'TurnUdp',
    username,
    password,
  };
}

function buildTurnConfig(role = 'client') {
  const urls = (process.env.TURN_URLS || '').split(',').map((u) => u.trim()).filter(Boolean);
  if (urls.length === 0) return null;
  if (process.env.TURN_USERNAME && process.env.TURN_PASSWORD) {
    return { urls, username: process.env.TURN_USERNAME, password: process.env.TURN_PASSWORD };
  }
  if (process.env.TURN_SHARED_SECRET) {
    const ttl = Number(process.env.TURN_TTL_SECONDS) || 600;
    const expiry = Math.floor(Date.now() / 1000) + ttl;
    // Host/Client 使用不同凭证，与生产 Server 按 role+identity 签发一致
    const username = `${expiry}:rb:${role}:${role}-${crypto.randomBytes(4).toString('hex')}`;
    // coturn REST 凭证固定用 HMAC-SHA1，与服务端签发逻辑一致
    // codeql[js/weak-cryptographic-algorithm]
    const password = crypto.createHmac('sha1', process.env.TURN_SHARED_SECRET)
      .update(username)
      .digest('base64');
    return { urls, username, password };
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(port, logs, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return;
    } catch {}
    await sleep(200);
  }
  throw new Error('relay start timeout:\n' + logs.join(''));
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { res, body: await res.json() };
}

function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function envelope(type, payload, sessionId) {
  return JSON.stringify({
    id: crypto.randomUUID(),
    type,
    payload,
    timestamp: Date.now(),
    ...(sessionId ? { sessionId } : {}),
  });
}

async function bundle(entry, format, outfile, globalName) {
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: format === 'iife' ? 'browser' : 'node',
    format,
    target: format === 'iife' ? undefined : 'node22',
    globalName,
    outfile,
    alias: format === 'iife' ? { '@remotebridge/shared': SHIM } : undefined,
    logLevel: 'silent',
  });
}

async function main() {
  const port = await getFreePort();
  const apiBase = `http://127.0.0.1:${port}/api/v1`;
  const wsBase = `ws://127.0.0.1:${port}/ws`;
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-m5-e2e-'));
  const logs = [];

  const server = spawn(process.execPath, [path.join(ROOT, 'apps', 'server', 'dist', 'index.js')], {
    cwd: path.join(ROOT, 'apps', 'server'),
    env: {
      ...process.env,
      RELAY_PORT: String(port),
      RELAY_HOST: '127.0.0.1',
      RB_DATA_DIR: tempDataDir,
      JWT_SECRET: 'p'.repeat(48),
      JWT_REFRESH_SECRET: 'q'.repeat(48),
      RL_REGISTER_MAX: '100',
      RL_AUTH_MAX: '100',
      RTC_SIGNALING_ENABLED: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (c) => logs.push(c.toString()));
  server.stderr.on('data', (c) => logs.push(c.toString()));

  let browser;
  let page;
  let hostWs;
  try {
    await waitForHealth(port, logs);

    const reg = await postJson(`${apiBase}/auth/register-host`, {
      name: 'p2p-resume-host',
      os: process.platform,
      version: '3.0.0',
    });
    const hostToken = reg.body.data.token;
    const pinRes = await postJson(`${apiBase}/auth/generate-pin`, { expiresIn: 300 }, {
      Authorization: `Bearer ${hostToken}`,
    });
    const clientId = `p2p-resume-client-${Date.now()}`;
    const connectRes = await fetch(`${apiBase}/auth/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: pinRes.body.data.pin, clientId, clientLabel: 'p2p-resume' }),
    });
    const connectBody = await connectRes.json();
    const sessionId = connectBody.data.sessionId;
    const cookie = connectRes.headers.getSetCookie().find((c) => c.startsWith('rb_access='));
    const accessToken = decodeURIComponent(cookie.split(';')[0].slice('rb_access='.length));

    hostWs = await openWs(`${wsBase}?token=${hostToken}&type=host`);

    // 300 KB 下载 / 200 KB 上传；下载从 120 KB 处续传
    const downloadBytes = crypto.randomBytes(300 * 1024);
    const downloadFile = path.join(tempDataDir, 'download.bin');
    fs.writeFileSync(downloadFile, downloadBytes);
    const downloadDigest = crypto.createHash('sha256').update(downloadBytes).digest('hex');
    const resumeOffset = 120 * 1024;
    const tailDigest = crypto.createHash('sha256').update(downloadBytes.subarray(resumeOffset)).digest('hex');
    const uploadLength = 200 * 1024;
    const uploadData = Buffer.alloc(uploadLength);
    for (let i = 0; i < uploadLength; i++) uploadData[i] = i % 251;
    const uploadDigest = crypto.createHash('sha256').update(uploadData).digest('hex');
    const closeAfter = 100 * 1024;
    const fileEtag = `"${downloadBytes.length}-e2e"`;

    const peerOut = path.join(os.tmpdir(), `rb-peer-${Date.now()}.cjs`);
    const p2pOut = path.join(os.tmpdir(), `rb-p2p-${Date.now()}.cjs`);
    const authOut = path.join(os.tmpdir(), `rb-auth-${Date.now()}.cjs`);
    await bundle(DESKTOP_PEER, 'cjs', peerOut);
    await bundle(DESKTOP_P2P, 'cjs', p2pOut);
    await bundle(DESKTOP_AUTH, 'cjs', authOut);
    const { PeerManager } = require(peerOut);
    const { P2pTransferManager } = require(p2pOut);
    const auth = require(authOut);
    fs.rmSync(peerOut, { force: true });
    fs.rmSync(p2pOut, { force: true });
    fs.rmSync(authOut, { force: true });

    auth.setP2pDownloadAuthorizationEnabled(true);
    const handle1 = auth.createP2pDownloadAuthorization({
      token: 'tok-full', clientId, sessionId, expiresAt: Date.now() + 60_000,
    });
    const handle2 = auth.createP2pDownloadAuthorization({
      token: 'tok-range', clientId, sessionId, expiresAt: Date.now() + 60_000,
    });
    const consumedTokens = [];
    const consumedHandles = [];

    let dcRef = null;
    let p2pPhase = true;
    let hostBytes = 0;
    let hostSeq = 0;
    let hostParts = [];
    let hostUploadDigest = null;
    let stopSnapshot = null;
    let uploadAcked = false;

    const appendUpload = (data) => {
      hostParts.push(Buffer.from(data));
      hostBytes += data.length;
      hostSeq += 1;
    };

    const maybeAck = (transferId, eof) => {
      if (!eof || uploadAcked) return;
      uploadAcked = true;
      const all = Buffer.concat(hostParts);
      hostParts = [];
      hostUploadDigest = crypto.createHash('sha256').update(all).digest('hex');
      hostWs.send(envelope('RESP_UPLOAD_ACK', {
        uploadId: transferId,
        fileName: 'upload.bin',
        savedPath: path.join(tempDataDir, 'upload.bin'),
        fileSize: all.length,
        clientId,
        sessionId,
      }, sessionId));
    };

    const p2p = new P2pTransferManager({
      sendControl: (message) => {
        hostWs.send(envelope(message.type, message.payload, sessionId));
        return true;
      },
      consumeDownloadHandle: (handle, cid, sid) => {
        const token = auth.consumeP2pDownloadAuthorization(handle, cid, sid);
        if (token) consumedHandles.push(handle);
        return token;
      },
      openDownload: async (params) => {
        consumedTokens.push(params.token);
        const handle = await fsp.open(downloadFile, 'r');
        const start = params.rangeStart ?? 0;
        const end = params.rangeEnd != null
          ? Math.min(params.rangeEnd, downloadBytes.length - 1)
          : downloadBytes.length - 1;
        return {
          ok: true,
          handle,
          filePath: downloadFile,
          clientId,
          totalSize: downloadBytes.length,
          start,
          end,
          contentType: 'application/octet-stream',
          fileName: 'download.bin',
          etag: fileEtag,
        };
      },
      beginUpload: async () => true,
      processUploadChunk: async (transferId, _seq, eof, data) => {
        // DataChannel 已切断后的迟到 P2P 帧不再计入，避免与 WS 续传重复
        if (!p2pPhase) return;
        appendUpload(data);
        if (p2pPhase && hostBytes >= closeAfter && dcRef) {
          p2pPhase = false;
          const dc = dcRef;
          dcRef = null;
          try { dc.close(); } catch {}
        }
        maybeAck(transferId, eof);
      },
      pauseUpload: async () => {
        stopSnapshot = {
          status: 'paused',
          receivedBytes: hostBytes,
          nextSeq: hostSeq,
          totalSize: uploadLength,
        };
        return stopSnapshot;
      },
      cancelUpload: async () => {},
      logger: { info: () => {}, warn: () => {}, error: console.error },
    });

    const turnConfig = buildTurnConfig('host');
    const browserTurnConfig = buildTurnConfig('client');
    const relayOnly = turnConfig !== null && browserTurnConfig !== null;
    const hostIceServers = relayOnly
      ? turnConfig.urls.map((url) => parseTurnServer(url, turnConfig.username, turnConfig.password)).filter(Boolean)
      : [];
    console.log('[spike] ICE mode:', relayOnly ? 'TURN relay-only' : 'host candidates');
    if (relayOnly) {
      console.log('[spike] host turn servers:', hostIceServers.map((s) => ({
        hostname: s.hostname,
        port: s.port,
        relayType: s.relayType,
        hasUser: !!s.username,
        hasPass: !!s.password,
      })));
    }

    const peer = new PeerManager({
      createPeerConnection: (name, config) => new ndc.PeerConnection(name, config),
      sendSignal: (payload) => {
        hostWs.send(envelope('RTC_SIGNAL', payload, sessionId));
        return true;
      },
      iceConfig: relayOnly
        ? {
          iceServers: hostIceServers,
          iceTransportPolicy: process.env.TURN_HOST_POLICY === 'all' ? 'all' : 'relay',
        }
        : { iceServers: [], iceTransportPolicy: 'all' },
      logger: {
        debug: process.env.TURN_DEBUG === '1'
          ? (...args) => console.log('[host]', ...args)
          : () => {},
        info: (...args) => console.log('[host]', ...args),
        warn: (...args) => console.warn('[host]', ...args),
        error: (...args) => console.error('[host]', ...args),
      },
      onPathChange: (sid, path) => console.log('[host] path', sid, path),
      onDataChannel: (sid, dc) => {
        dcRef = dc;
        p2p.attachChannel(sid, dc);
      },
    });

    hostWs.on('message', (data, isBinary) => {
      if (isBinary) {
        // 浏览器 WS 回退续传：Host 真实路径由 client.onBinary(processUploadChunkFrame)
        // 解码；这里直接调用共享 codec + 本脚本 sink。
        if (!p2pPhase) {
          try {
            const frame = decodeUploadChunkFrame(Buffer.from(data));
            appendUpload(frame.data);
            maybeAck(frame.transferId, frame.eof);
          } catch (err) {
            console.error('[spike] upload frame decode failed:', err);
          }
        }
        return;
      }
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'RTC_SIGNAL') {
          peer.handleSignal(msg.payload);
        }
        else if (msg.type === 'CMD_P2P_TRANSFER_START') p2p.handleStart(msg.payload);
        else if (msg.type === 'CMD_P2P_TRANSFER_CANCEL') p2p.handleCancel(msg.payload);
        else if (msg.type === 'CMD_P2P_UPLOAD_STOP') p2p.handleStop(msg.payload);
      } catch {
        // ignore
      }
    });

    const webPeerOut = path.join(os.tmpdir(), `rb-web-peer-${Date.now()}.js`);
    const webP2pOut = path.join(os.tmpdir(), `rb-web-p2p-${Date.now()}.js`);
    await bundle(WEB_PEER, 'iife', webPeerOut, 'RBPeer');
    await bundle(WEB_P2P, 'iife', webP2pOut, 'RBP2P');
    const pageHtml = `<!doctype html><html><body>
<script>${fs.readFileSync(webPeerOut, 'utf8')}</script>
<script>${fs.readFileSync(webP2pOut, 'utf8')}</script>
</body></html>`;
    fs.rmSync(webPeerOut, { force: true });
    fs.rmSync(webP2pOut, { force: true });

    const httpServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(pageHtml);
    });
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const pagePort = httpServer.address().port;

    browser = await chromium.launch({
      headless: true,
      args: ['--disable-features=WebRtcHideLocalIpsWithMdns', '--allow-loopback-in-peer-connection'],
    });
    page = await browser.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error' || msg.text().startsWith('[ice]')) {
        console.log('[browser]', msg.text());
      }
    });
    await page.goto(`http://127.0.0.1:${pagePort}/`);

    const browserResult = await page.evaluate(async ({
      wsUrl, sessionId, clientId, downloadLength, uploadLength, resumeOffset,
      handle1, handle2, fileEtag, turn,
    }) => {
      const hex = async (buf) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)))
        .map((b) => b.toString(16).padStart(2, '0')).join('');

      // 与 app-store 相同的上传帧编码（浏览器无 Buffer）
      const encodeUploadFrame = (uploadId, seq, eof, data) => {
        const idBytes = new TextEncoder().encode(uploadId);
        const frame = new Uint8Array(1 + 1 + 2 + idBytes.length + 4 + 4 + data.length);
        const view = new DataView(frame.buffer);
        let pos = 0;
        view.setUint8(pos, 1); pos += 1;
        view.setUint8(pos, eof ? 0b01 : 0); pos += 1;
        view.setUint16(pos, idBytes.length); pos += 2;
        frame.set(idBytes, pos); pos += idBytes.length;
        view.setUint32(pos, seq); pos += 4;
        view.setUint32(pos, data.length); pos += 4;
        frame.set(data, pos);
        return frame;
      };

      return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        ws.binaryType = 'arraybuffer';
        const timer = setTimeout(() => reject(new Error('p2p resume e2e timeout')), 110000);
        let peer;
        let p2p;
        let ackResolve;
        let ackReject;
        const ackPromise = new Promise((res, rej) => { ackResolve = res; ackReject = rej; });

        ws.onerror = () => reject(new Error('browser ws error'));
        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data);
            if (msg.type === 'RTC_SIGNAL') {
              peer?.handleSignal(msg.payload);
            } else {
              p2p?.handleControlMessage(msg);
              if (msg.type === 'RESP_UPLOAD_ACK' && msg.payload?.uploadId === 'up-1') ackResolve(msg.payload);
              if (msg.type === 'RESP_UPLOAD_ERROR' && msg.payload?.uploadId === 'up-1') {
                ackReject(new Error(msg.payload.message || 'upload error'));
              }
            }
          } catch {
            // ignore
          }
        };
        ws.onopen = async () => {
          try {
            console.log('[ice] browser turn config', JSON.stringify(turn
              ? { urls: turn.urls, hasUser: !!turn.username, hasPass: !!turn.password }
              : null));
            peer = new RBPeer.BrowserPeerManager({
              sessionId,
              clientId,
              sendSignal: (payload) => ws.send(JSON.stringify({
                id: crypto.randomUUID(),
                type: 'RTC_SIGNAL',
                payload,
                timestamp: Date.now(),
                sessionId: payload.sessionId,
              })),
              iceConfig: turn
                ? {
                  iceServers: [{
                    urls: turn.urls,
                    username: turn.username,
                    credential: turn.password,
                  }],
                  iceTransportPolicy: 'relay',
                }
                : { iceServers: [] },
              onStateChange: (state) => console.log('[ice] connection', state),
              onPathChange: (path) => {
                console.log('[ice] path', path);
                void peer.getDiagnostics().then((d) => console.log('[ice] diag', JSON.stringify(d)));
              },
              onError: (err) => {
                console.log('[ice] error', String(err));
                reject(err);
              },
            });
            await peer.connect();
            await new Promise((res, rej) => {
              const deadline = setTimeout(() => rej(new Error('datachannel open timeout')), 45000);
              const check = () => {
                const dc = peer.getDataChannel();
                if (dc && dc.readyState === 'open') { clearTimeout(deadline); res(); return; }
                setTimeout(check, 50);
              };
              check();
            });

            p2p = new RBP2P.P2pTransferClient({
              sessionId,
              clientId,
              sendControl: (message) => ws.send(JSON.stringify({
                id: crypto.randomUUID(),
                type: message.type,
                payload: message.payload,
                timestamp: Date.now(),
                sessionId: message.sessionId ?? sessionId,
              })),
              getDataChannel: () => peer.getDataChannel(),
              maxMessageSize: 65536,
              controlTimeoutMs: 15000,
            });

            // 1) 一次性 p2pHandle 全量下载
            const dlFull = await p2p.download({
              transferId: 'dl-full',
              p2pHandle: handle1,
              expectedEtag: fileEtag,
              expectedSize: downloadLength,
            });
            const fullDigest = await hex(dlFull.data);

            // 2) Range 续传：只取尾部
            const dlTail = await p2p.download({
              transferId: 'dl-tail',
              p2pHandle: handle2,
              rangeStart: resumeOffset,
              expectedEtag: fileEtag,
              expectedSize: downloadLength,
            });
            const tailDigest = await hex(dlTail.data);

            // 3) 上传：Host 在约 100 KB 处切断通道
            const uploadData = new Uint8Array(uploadLength);
            for (let i = 0; i < uploadLength; i++) uploadData[i] = i % 251;
            const uploadDigest = await hex(uploadData);

            let p2pUploadError = '';
            try {
              await p2p.upload({
                transferId: 'up-1',
                file: new Blob([uploadData]),
                upload: {
                  uploadId: 'up-1',
                  fileName: 'upload.bin',
                  mimeType: 'application/octet-stream',
                  category: 'documents',
                  totalSize: uploadLength,
                },
              });
            } catch (err) {
              p2pUploadError = err instanceof Error ? err.message : String(err);
            }

            const stopped = await p2p.stopUpload('up-1');

            // 从 Host 确认 offset 继续用 WS 二进制帧发送剩余字节
            let offset = stopped.receivedBytes;
            let seq = stopped.nextSeq;
            const chunkSize = 32 * 1024;
            while (offset < uploadData.length) {
              const end = Math.min(offset + chunkSize, uploadData.length);
              const frame = encodeUploadFrame('up-1', seq, end >= uploadData.length, uploadData.subarray(offset, end));
              ws.send(frame.buffer);
              offset = end;
              seq += 1;
            }
            const ack = await ackPromise;

            clearTimeout(timer);
            resolve({
              fullBytes: dlFull.data.length,
              fullDigest,
              tailBytes: dlTail.data.length,
              tailDigest,
              uploadDigest,
              p2pUploadError,
              stopped,
              ack,
              path: peer.getPath(),
            });
          } catch (err) {
            reject(err);
          }
        };
      });
    }, {
      wsUrl: `${wsBase}?token=${accessToken}&type=client`,
      sessionId,
      clientId,
      downloadLength: downloadBytes.length,
      uploadLength,
      resumeOffset,
      handle1,
      handle2,
      fileEtag,
      turn: browserTurnConfig
        ? {
          urls: browserTurnConfig.urls,
          username: browserTurnConfig.username,
          password: browserTurnConfig.password,
        }
        : null,
    }, { timeout: 130000 });

    await sleep(200);
    console.log('[spike] browser result:', JSON.stringify({
      ...browserResult,
      tailDigest: browserResult.tailDigest,
      stopped: browserResult.stopped,
      ack: { fileSize: browserResult.ack?.fileSize },
    }));
    console.log('[spike] expected full sha256:', downloadDigest);
    console.log('[spike] expected tail sha256:', tailDigest);
    console.log('[spike] host upload sha256:', hostUploadDigest);
    console.log('[spike] expected upload sha256:', uploadDigest);
    console.log('[spike] consumed tokens:', consumedTokens.join(','));

    if (relayOnly && browserResult.path !== 'turn') {
      throw new Error(`relay-only transfer selected unexpected path: ${browserResult.path}`);
    }
    if (browserResult.fullBytes !== downloadBytes.length || browserResult.fullDigest !== downloadDigest) {
      throw new Error('full download SHA-256 mismatch');
    }
    if (browserResult.tailBytes !== downloadBytes.length - resumeOffset || browserResult.tailDigest !== tailDigest) {
      throw new Error('range download SHA-256 mismatch');
    }
    if (!browserResult.stopped || browserResult.stopped.status !== 'paused') {
      throw new Error('host did not report a paused upload');
    }
    if (browserResult.stopped.receivedBytes <= 0 || browserResult.stopped.receivedBytes >= uploadLength) {
      throw new Error(`unexpected host-confirmed offset: ${browserResult.stopped.receivedBytes}`);
    }
    if (hostUploadDigest !== uploadDigest) {
      throw new Error('upload resume SHA-256 mismatch');
    }
    if (browserResult.ack?.fileSize !== uploadLength) {
      throw new Error('upload ACK size mismatch');
    }
    if (consumedTokens.length !== 2) {
      throw new Error('p2p handles were not consumed exactly once');
    }
    console.log('[spike] PASS');

    httpServer.close();
  } finally {
    try { await page?.close(); } catch {}
    try { await browser?.close(); } catch {}
    try { hostWs?.close(); } catch {}
    try { ndc.cleanup(); } catch {}
    try { server.kill(); } catch {}
    await sleep(300);
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(tempDataDir, { recursive: true, force: true }); break; }
      catch { await sleep(100); }
    }
  }
}

main().catch((err) => {
  console.error('[spike] FAIL:', err);
  process.exit(1);
});
