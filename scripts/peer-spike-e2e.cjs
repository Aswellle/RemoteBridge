#!/usr/bin/env node
/**
 * M3 end-to-end spike: BrowserPeerManager ↔ Relay RTC_SIGNAL ↔ Desktop PeerManager.
 *
 * - spawns an isolated relay (RTC signaling enabled);
 * - registers a host, generates a PIN, creates a client session;
 * - runs the real desktop PeerManager (node-datachannel) over a Host WS;
 * - runs the real BrowserPeerManager (native RTCPeerConnection) in Chromium;
 * - opens rb-file-v1, sends 16 KiB random bytes, echoes on the Host and compares
 *   SHA-256 in the browser; reports selected candidate paths.
 *
 * The host echoes only for this spike; no file business is involved.
 */
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');
const { build } = requireFromDesktop('esbuild');
const { WebSocket } = require('ws');
const { chromium } = require('playwright');

function requireFromDesktop(name) {
  const req = createRequire(path.join(__dirname, '..', 'apps', 'desktop', 'package.json'));
  return req(name);
}

const ROOT = path.resolve(__dirname, '..');
const DESKTOP_PEER = path.join(ROOT, 'apps', 'desktop', 'src', 'main', 'peer', 'peer-manager.ts');
const WEB_PEER = path.join(ROOT, 'apps', 'web', 'src', 'lib', 'peer', 'peer-manager.ts');
const ndc = requireFromDesktop('node-datachannel');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    } catch {
      // not ready
    }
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

function envelope(payload) {
  return JSON.stringify({
    id: crypto.randomUUID(),
    type: 'RTC_SIGNAL',
    payload,
    timestamp: Date.now(),
    sessionId: payload.sessionId,
  });
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timeout')), ms)),
  ]);
}

async function main() {
  const port = await getFreePort();
  const apiBase = `http://127.0.0.1:${port}/api/v1`;
  const wsBase = `ws://127.0.0.1:${port}/ws`;
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-peer-e2e-'));
  const logs = [];

  const server = spawn(process.execPath, [path.join(ROOT, 'apps', 'server', 'dist', 'index.js')], {
    cwd: path.join(ROOT, 'apps', 'server'),
    env: {
      ...process.env,
      RELAY_PORT: String(port),
      RELAY_HOST: '127.0.0.1',
      RB_DATA_DIR: tempDataDir,
      JWT_SECRET: 'e'.repeat(48),
      JWT_REFRESH_SECRET: 'f'.repeat(48),
      RL_REGISTER_MAX: '100',
      RL_AUTH_MAX: '100',
      RTC_SIGNALING_ENABLED: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (c) => logs.push(c.toString()));
  server.stderr.on('data', (c) => logs.push(c.toString()));

  let browser;
  let hostWs;
  let page;
  try {
    await waitForHealth(port, logs);

    const reg = await postJson(`${apiBase}/auth/register-host`, {
      name: 'spike-host',
      os: process.platform,
      version: '3.0.0',
    });
    const hostToken = reg.body.data.token;
    const pinRes = await postJson(`${apiBase}/auth/generate-pin`, { expiresIn: 300 }, {
      Authorization: `Bearer ${hostToken}`,
    });
    const clientId = `spike-client-${Date.now()}`;
    const connectRes = await fetch(`${apiBase}/auth/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: pinRes.body.data.pin, clientId, clientLabel: 'spike-browser' }),
    });
    const connectBody = await connectRes.json();
    const sessionId = connectBody.data.sessionId;
    const cookie = connectRes.headers.getSetCookie().find((c) => c.startsWith('rb_access='));
    const accessToken = decodeURIComponent(cookie.split(';')[0].slice('rb_access='.length));

    hostWs = await openWs(`${wsBase}?token=${hostToken}&type=host`);

    // 打包/执行真实的 desktop PeerManager
    const desktopOut = path.join(os.tmpdir(), `rb-peer-manager-${Date.now()}.cjs`);
    await build({
      entryPoints: [DESKTOP_PEER],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      outfile: desktopOut,
      logLevel: 'silent',
    });
    const { PeerManager } = require(desktopOut);
    fs.rmSync(desktopOut, { force: true });

    let hostChannel = null;
    let hostDigest = null;
    const manager = new PeerManager({
      createPeerConnection: (name, config) => new ndc.PeerConnection(name, config),
      sendSignal: (payload) => {
        hostWs.send(envelope(payload));
        return true;
      },
      iceConfig: { iceServers: [], iceTransportPolicy: 'all' },
      onDataChannel: (_sessionId, dc) => {
        hostChannel = dc;
        dc.onMessage((msg) => {
          const buf = Buffer.isBuffer(msg) ? msg : Buffer.from(msg);
          hostDigest = crypto.createHash('sha256').update(buf).digest('hex');
          dc.sendMessageBinary(buf);
        });
      },
    });
    hostWs.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'RTC_SIGNAL') manager.handleSignal(msg.payload);
        if (msg.type === 'ERROR' && msg.payload?.code?.startsWith('RTC_')) {
          console.error('[host] relay error:', msg.payload);
        }
      } catch {
        // ignore
      }
    });

    // 浏览器端真实 BrowserPeerManager（esbuild 打包为 IIFE）
    const webBundle = await build({
      entryPoints: [WEB_PEER],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      globalName: 'RBPeer',
      write: false,
      logLevel: 'silent',
    });
    const webJs = webBundle.outputFiles[0].text;
    const pageHtml = `<!doctype html><html><body><script>${webJs}</script></body></html>`;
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

    const browserResult = await withTimeout(page.evaluate(async ({ wsUrl, sessionId, clientId }) => {
      const hex = async (buf) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)))
        .map((b) => b.toString(16).padStart(2, '0')).join('');

      return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        let manager;
        const timer = setTimeout(() => reject(new Error('browser e2e timeout')), 25000);

        ws.onerror = () => reject(new Error('browser ws error'));
        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data);
            if (msg.type === 'RTC_SIGNAL') manager?.handleSignal(msg.payload);
            else if (msg.type === 'ERROR' && String(msg.payload?.code || '').startsWith('RTC_')) {
              reject(new Error('relay: ' + msg.payload.code));
            }
          } catch {
            // ignore
          }
        };
        ws.onopen = async () => {
          try {
            manager = new RBPeer.BrowserPeerManager({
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
            await manager.connect();

            const dc = await new Promise((resolve, reject) => {
              const deadline = setTimeout(() => reject(new Error('datachannel open timeout')), 20000);
              const check = () => {
                const channel = manager.getDataChannel();
                if (channel && channel.readyState === 'open') {
                  clearTimeout(deadline);
                  return resolve(channel);
                }
                setTimeout(check, 50);
              };
              check();
            });

            const data = new Uint8Array(16 * 1024);
            crypto.getRandomValues(data);
            const expected = await hex(data);
            dc.binaryType = 'arraybuffer';
            const echoed = new Promise((resolve, reject) => {
              const deadline = setTimeout(() => reject(new Error('echo timeout')), 15000);
              dc.onmessage = (event) => { clearTimeout(deadline); resolve(event.data); };
            });
            dc.send(data);
            const got = new Uint8Array(await echoed);
            const digest = await hex(got);
            clearTimeout(timer);
            resolve({
              ok: got.length === data.length && digest === expected,
              bytes: got.length,
              path: manager.getPath(),
            });
          } catch (err) {
            reject(err);
          }
        };
      });
    }, { wsUrl: `${wsBase}?token=${accessToken}&type=client`, sessionId, clientId }), 30000, 'browser e2e');

    await sleep(300);
    const hostPath = manager.getPath(sessionId);
    const pair = manager.getSelectedPair(sessionId);
    console.log('[spike] browser result:', JSON.stringify(browserResult));
    console.log('[spike] host path:', hostPath, pair ? `${pair.local.type}->${pair.remote.type}` : '');
    console.log('[spike] host echo sha256:', hostDigest);

    if (!browserResult.ok) throw new Error('browser SHA-256/length mismatch');
    console.log('[spike] PASS');

    httpServer.close();
  } finally {
    // Playwright 的 close() 是异步的：未 await 的 rejection 会在 PASS 后把进程打成 exit 1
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
