#!/usr/bin/env node
/**
 * M4 vertical-slice spike: real DataChannel download + upload.
 *
 * - real BrowserPeerManager + P2pTransferClient in Chromium;
 * - real Desktop PeerManager + P2pTransferManager over node-datachannel;
 * - control messages through the real Relay (RTC_SIGNAL + P2P control routing);
 * - download streams a 300 KB fixture and compares SHA-256 in the browser;
 * - upload streams a 200 KB Blob to a host-side sink, compares SHA-256.
 *
 * The host openDownload/upload sink are script-local: token/PathGuard/processor
 * security is covered by unit tests; this spike proves wire codec, framing,
 * backpressure plumbing and control routing end-to-end.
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
const WEB_PEER = path.join(ROOT, 'apps', 'web', 'src', 'lib', 'peer', 'peer-manager.ts');
const WEB_P2P = path.join(ROOT, 'apps', 'web', 'src', 'lib', 'peer', 'p2p-transfer.ts');
const ndc = requireFromDesktop('node-datachannel');
const { build } = requireFromDesktop('esbuild');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-p2p-e2e-'));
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
      name: 'p2p-spike-host',
      os: process.platform,
      version: '3.0.0',
    });
    const hostToken = reg.body.data.token;
    const pinRes = await postJson(`${apiBase}/auth/generate-pin`, { expiresIn: 300 }, {
      Authorization: `Bearer ${hostToken}`,
    });
    const clientId = `p2p-spike-client-${Date.now()}`;
    const connectRes = await fetch(`${apiBase}/auth/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: pinRes.body.data.pin, clientId, clientLabel: 'p2p-spike' }),
    });
    const connectBody = await connectRes.json();
    const sessionId = connectBody.data.sessionId;
    const cookie = connectRes.headers.getSetCookie().find((c) => c.startsWith('rb_access='));
    const accessToken = decodeURIComponent(cookie.split(';')[0].slice('rb_access='.length));

    hostWs = await openWs(`${wsBase}?token=${hostToken}&type=host`);

    // 固定小文件：300 KB 下载 / 200 KB 上传
    const downloadBytes = crypto.randomBytes(300 * 1024);
    const downloadFile = path.join(tempDataDir, 'download.bin');
    fs.writeFileSync(downloadFile, downloadBytes);
    const downloadDigest = crypto.createHash('sha256').update(downloadBytes).digest('hex');
    const uploadDigest = crypto.createHash('sha256').update(downloadBytes.subarray(0, 200 * 1024)).digest('hex');

    const peerOut = path.join(os.tmpdir(), `rb-peer-${Date.now()}.cjs`);
    const p2pOut = path.join(os.tmpdir(), `rb-p2p-${Date.now()}.cjs`);
    await bundle(DESKTOP_PEER, 'cjs', peerOut);
    await bundle(DESKTOP_P2P, 'cjs', p2pOut);
    const { PeerManager } = require(peerOut);
    const { P2pTransferManager } = require(p2pOut);
    fs.rmSync(peerOut, { force: true });
    fs.rmSync(p2pOut, { force: true });

    let hostUploadChunks = [];
    let hostUploadDigest = null;

    const p2p = new P2pTransferManager({
      sendControl: (message) => {
        hostWs.send(envelope(message.type, message.payload, sessionId));
        return true;
      },
      openDownload: async () => {
        const handle = await fsp.open(downloadFile, 'r');
        return {
          ok: true,
          handle,
          filePath: downloadFile,
          clientId,
          totalSize: downloadBytes.length,
          start: 0,
          end: downloadBytes.length - 1,
          contentType: 'application/octet-stream',
          fileName: 'download.bin',
        };
      },
      beginUpload: async () => true,
      processUploadChunk: async (transferId, _seq, eof, data) => {
        hostUploadChunks.push(Buffer.from(data));
        if (eof) {
          const all = Buffer.concat(hostUploadChunks);
          hostUploadChunks = [];
          hostUploadDigest = crypto.createHash('sha256').update(all).digest('hex');
          hostWs.send(envelope('RESP_UPLOAD_ACK', {
            uploadId: transferId,
            fileName: 'upload.bin',
            savedPath: path.join(tempDataDir, 'upload.bin'),
            fileSize: all.length,
            clientId,
            sessionId,
          }, sessionId));
        }
      },
      cancelUpload: async () => {},
      pauseUpload: async () => null,
      logger: { info: () => {}, warn: () => {}, error: console.error },
    });

    const peer = new PeerManager({
      createPeerConnection: (name, config) => new ndc.PeerConnection(name, config),
      sendSignal: (payload) => {
        hostWs.send(envelope('RTC_SIGNAL', payload, sessionId));
        return true;
      },
      iceConfig: { iceServers: [], iceTransportPolicy: 'all' },
      onDataChannel: (sid, dc) => p2p.attachChannel(sid, dc),
    });

    hostWs.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'RTC_SIGNAL') peer.handleSignal(msg.payload);
        else if (msg.type === 'CMD_P2P_TRANSFER_START') p2p.handleStart(msg.payload);
        else if (msg.type === 'CMD_P2P_TRANSFER_CANCEL') p2p.handleCancel(msg.payload);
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
    await page.goto(`http://127.0.0.1:${pagePort}/`);

    const browserResult = await page.evaluate(async ({ wsUrl, sessionId, clientId, downloadLength, uploadLength }) => {
      const hex = async (buf) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)))
        .map((b) => b.toString(16).padStart(2, '0')).join('');

      return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        const timer = setTimeout(() => reject(new Error('p2p e2e timeout')), 40000);
        let peer;
        let p2p;

        ws.onerror = () => reject(new Error('browser ws error'));
        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data);
            if (msg.type === 'RTC_SIGNAL') peer?.handleSignal(msg.payload);
            else p2p?.handleControlMessage(msg);
          } catch {
            // ignore
          }
        };
        ws.onopen = async () => {
          try {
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
              iceConfig: { iceServers: [] },
              onError: (err) => reject(err),
            });
            await peer.connect();
            await new Promise((res, rej) => {
              const deadline = setTimeout(() => rej(new Error('datachannel open timeout')), 20000);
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

            const dl = await p2p.download({ transferId: 'dl-1', token: 'script-unused' });
            const downloadDigest = await hex(dl.data);

            const uploadData = new Uint8Array(uploadLength);
            for (let i = 0; i < uploadLength; i++) uploadData[i] = i % 251;
            const uploadDigest = await hex(uploadData);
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

            clearTimeout(timer);
            resolve({
              downloadBytes: dl.data.length,
              downloadOk: dl.data.length === downloadLength,
              downloadDigest,
              uploadDigest,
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
      uploadLength: 200 * 1024,
    }, { timeout: 45000 });

    await sleep(200);
    console.log('[spike] browser result:', JSON.stringify(browserResult));
    console.log('[spike] expected download sha256:', downloadDigest);
    console.log('[spike] host upload sha256:', hostUploadDigest);
    console.log('[spike] expected upload sha256:', browserResult.uploadDigest);

    if (!browserResult.downloadOk || browserResult.downloadDigest !== downloadDigest) {
      throw new Error('download SHA-256 mismatch');
    }
    if (hostUploadDigest !== browserResult.uploadDigest) {
      throw new Error('upload SHA-256 mismatch');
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
