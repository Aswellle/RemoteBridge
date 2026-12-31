#!/usr/bin/env node
/**
 * M7 staging Connect smoke（非官方临时域名）。
 *
 * 两种模式：
 *
 * 1) 本地模式（默认）：在 127.0.0.1 启动 server/web/coturn 和 HTTPS+WSS
 *    反向代理，验证 https://connect.staging.localhost:8443。
 * 2) 远程模式：对已部署的 staging 站点验收：
 *      SMOKE_BASE_URL=https://connect.example.com node scripts/staging-connect-smoke.cjs
 *    - 不启动本地进程/代理，直接访问远程 HTTPS/WSS；
 *    - 校验真实证书链（自签名环境请用本地模式）；
 *    - 默认要求 ICE 配置已启用 TURN，可用 SMOKE_EXPECT_TURN=0 跳过。
 *
 * 检查项：
 * - Web 页面与 /privacy 可访问；
 * - HTTPS API（注册/PIN/连接/ICE 配置）可用；
 * - WSS 控制通道与 RTC_SIGNAL 转发可用；
 * - 配置了 coturn 时，ICE 配置返回短时 TURN 凭证。
 *
 * 本地模式前置条件（由 runbook/README 提供）：
 * - `pnpm --filter @remotebridge/server build`
 * - 以 staging URL 构建 web：
 *   NEXT_PUBLIC_API_URL=https://connect.staging.localhost:8443/api/v1 \
 *   NEXT_PUBLIC_WS_URL=wss://connect.staging.localhost:8443/ws \
 *   pnpm --filter @remotebridge/web build
 * - 本地存在 `remotebridge-coturn:4.6.1-local`（可选；没有则跳过 TURN 断言）
 *
 * 本地模式把脚本自签的证书当作受信任根证书传给 Node/ws；远程模式用系统信任链，
 * 内部 CA（IP 部署）用 SMOKE_CA_CERT 指定根证书。
 */
const REMOTE_BASE_URL = (process.env.SMOKE_BASE_URL || '').trim().replace(/\/+$/, '');
const REMOTE = REMOTE_BASE_URL.length > 0;
const ALLOW_SELF_SIGNED = !REMOTE;
// 本地模式生成证书后才赋值；`request`/`openWs` 用它做 CA，而不是关闭证书校验。
let TRUSTED_CA = null;
// Chromium 不走 NODE_EXTRA_CA_CERTS：把 root.crt 装进系统信任库即可正常校验，
// 确实无法安装时才显式设置 SMOKE_BROWSER_IGNORE_HTTPS=1 放弃校验。
const IGNORE_BROWSER_HTTPS = ALLOW_SELF_SIGNED || process.env.SMOKE_BROWSER_IGNORE_HTTPS === '1';

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { WebSocket } = require('ws');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const CA_CERT_PATH = (process.env.SMOKE_CA_CERT || '').trim();
const CA_CERT = CA_CERT_PATH ? fs.readFileSync(CA_CERT_PATH) : undefined;
/** 出站 TLS 的 CA 选项：本地模式用自签证书，远程模式用 SMOKE_CA_CERT（若有）。 */
function caOptions() {
  const ca = TRUSTED_CA || CA_CERT;
  return ca ? { ca } : {};
}
const LOCAL_DOMAIN = 'connect.staging.localhost';
const LOCAL_HTTPS_PORT = 8443;
const REMOTE_URL = REMOTE ? new URL(REMOTE_BASE_URL) : null;
if (REMOTE_URL && REMOTE_URL.protocol !== 'https:') {
  console.error('[staging] SMOKE_BASE_URL must start with https://');
  process.exit(1);
}
const DOMAIN = REMOTE_URL ? REMOTE_URL.hostname : LOCAL_DOMAIN;
const HTTPS_PORT = REMOTE_URL ? (REMOTE_URL.port || '443') : LOCAL_HTTPS_PORT;
const BASE_URL = REMOTE_URL ? REMOTE_URL.origin : `https://${LOCAL_DOMAIN}:${LOCAL_HTTPS_PORT}`;
const WS_BASE_URL = BASE_URL.replace(/^https:/, 'wss:');
const SERVER_PORT = 3101;
const WEB_PORT = 3100;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readSecret() {
  try {
    const env = fs.readFileSync(path.join(ROOT, 'deploy', 'coturn', '.env'), 'utf8');
    const match = /^TURN_SHARED_SECRET=(.+)$/m.exec(env);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

function ensureCert(dir) {
  const key = path.join(dir, 'staging-key.pem');
  const cert = path.join(dir, 'staging-cert.pem');
  if (fs.existsSync(key) && fs.existsSync(cert)) return { key, cert };
  const result = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', key, '-out', cert, '-days', '2',
    '-subj', `/CN=${DOMAIN}`,
    '-addext', `subjectAltName=DNS:${DOMAIN}`,
  ], { stdio: 'pipe' });
  if (result.status !== 0) {
    throw new Error('openssl failed: ' + (result.stderr?.toString() || ''));
  }
  return { key, cert };
}

function request(url, options = {}, body = null) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = https.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: options.method || 'GET',
      headers: options.headers || {},
      ...caOptions(),
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        setCookies: res.headers['set-cookie'] || [],
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function post(url, data, headers = {}) {
  const body = Buffer.from(JSON.stringify(data));
  const res = await request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': body.length, ...headers },
  }, body);
  let json = null;
  try { json = JSON.parse(res.body.toString()); } catch {}
  return { ...res, json };
}

function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, caOptions());
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function waitMessage(ws, predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('ws message timeout'));
    }, timeoutMs);
    const onMessage = (data) => {
      let message;
      try { message = JSON.parse(data.toString()); } catch { return; }
      if (!predicate(message)) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(message);
    };
    ws.on('message', onMessage);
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

async function main() {
  const local = !REMOTE;
  let tempDir = null;
  let hostTokenDir = null;
  let key = null;
  let cert = null;
  let turnSecret = null;
  if (local) {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-staging-smoke-'));
    ({ key, cert } = ensureCert(tempDir));
    // 脚本自签的证书即本地模式的信任根：主机名固定为 LOCAL_DOMAIN，主机校验依然生效。
    TRUSTED_CA = fs.readFileSync(cert);
    turnSecret = readSecret();
    hostTokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-staging-data-'));
  }
  const children = [];
  let coturnContainer = null;
  let proxy = null;

  const start = (name, command, args, options = {}) => {
    const child = spawn(command, args, {
      cwd: options.cwd || ROOT,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => process.env.STAGING_DEBUG === '1' && process.stdout.write(`[${name}] ${chunk}`));
    child.stderr.on('data', (chunk) => process.env.STAGING_DEBUG === '1' && process.stderr.write(`[${name}] ${chunk}`));
    children.push(child);
    return child;
  };

  try {
    // 1) 本地模式：可选启动 coturn（镜像由 deploy/coturn 的本地构建流程提供）
    if (local && turnSecret) {
      const image = spawnSync('docker', ['image', 'inspect', 'remotebridge-coturn:4.6.1-local'], { stdio: 'ignore' });
      if (image.status === 0) {
        const entry = path.join(ROOT, 'deploy', 'coturn', 'entrypoint.sh');
        const run = spawnSync('docker', [
          'run', '-d', '--rm', '--name', 'rb-staging-smoke-coturn',
          '-p', '3478:3478/udp', '-p', '3478:3478/tcp',
          '-p', '49160-49200:49160-49200/udp',
          '-e', 'TURN_REALM=remotebridge.staging',
          '-e', `TURN_SHARED_SECRET=${turnSecret}`,
          '-e', 'TURN_EXTERNAL_IP=127.0.0.1',
          '-e', 'TURN_DENY_PRIVATE_PEERS=0',
          '-v', `${entry}:/entrypoint.sh:ro`,
          '--entrypoint', '/bin/sh',
          'remotebridge-coturn:4.6.1-local', '/entrypoint.sh',
        ], { stdio: 'pipe' });
        if (run.status === 0) {
          coturnContainer = 'rb-staging-smoke-coturn';
          console.log('[staging] coturn started');
        } else {
          console.warn('[staging] coturn start failed:', run.stderr?.toString());
        }
      }
    }

    if (local) {
      // 2) server（经代理暴露，不直接对外）
      start('server', process.execPath, [path.join(ROOT, 'apps', 'server', 'dist', 'index.js')], {
        cwd: path.join(ROOT, 'apps', 'server'),
        env: {
          RELAY_PORT: String(SERVER_PORT),
          RELAY_HOST: '127.0.0.1',
          RB_DATA_DIR: hostTokenDir,
          JWT_SECRET: 's'.repeat(48),
          JWT_REFRESH_SECRET: 'r'.repeat(48),
          ALLOWED_ORIGINS: `${BASE_URL}`,
          RTC_SIGNALING_ENABLED: 'true',
          ...(turnSecret
            ? {
              ICE_STUN_URLS: 'stun:127.0.0.1:3478',
              ICE_TURN_URLS: 'turn:127.0.0.1:3478?transport=udp',
              TURN_SHARED_SECRET: turnSecret,
            }
            : {}),
          CONNECT_MAX_ACTIVE_SESSIONS_PER_HOST: '20',
          CONNECT_MAX_ACTIVE_SESSIONS_PER_CLIENT: '5',
        },
      });

      // 3) web（需已按 staging URL 构建）
      if (!fs.existsSync(path.join(ROOT, 'apps', 'web', '.next', 'BUILD_ID'))) {
        throw new Error('web 未构建：请先按脚本头部说明以 staging URL 执行 web build');
      }
      const webRequire = createRequire(path.join(ROOT, 'apps', 'web', 'package.json'));
      const nextBin = webRequire.resolve('next/dist/bin/next');
      start('web', process.execPath, [nextBin, 'start', '-p', String(WEB_PORT)], {
        cwd: path.join(ROOT, 'apps', 'web'),
        env: { NODE_ENV: 'production' },
      });

      // 4) HTTPS/WSS 反向代理
      proxy = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
        const isServerPath = req.url.startsWith('/api/') || req.url.startsWith('/health') || req.url.startsWith('/ws');
        const upstreamPort = isServerPath ? SERVER_PORT : WEB_PORT;
        const upstream = http.request({
          host: '127.0.0.1',
          port: upstreamPort,
          path: req.url,
          method: req.method,
          headers: req.headers,
        }, (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
          upstreamRes.pipe(res);
        });
        upstream.on('error', () => {
          if (res.headersSent) {
            res.destroy();
            return;
          }
          res.writeHead(502);
          res.end('upstream unavailable');
        });
        req.pipe(upstream);
      });
      proxy.on('upgrade', (req, socket, head) => {
        const upstream = http.request({
          host: '127.0.0.1',
          port: SERVER_PORT,
          path: req.url,
          method: req.method,
          headers: req.headers,
        });
        upstream.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
          socket.write(
            `HTTP/1.1 101 Switching Protocols\r\n` +
            Object.entries(upstreamRes.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') +
            '\r\n\r\n',
          );
          if (upstreamHead?.length) socket.write(upstreamHead);
          upstreamSocket.pipe(socket);
          socket.pipe(upstreamSocket);
          upstreamSocket.on('error', () => socket.destroy());
          socket.on('error', () => upstreamSocket.destroy());
        });
        upstream.on('error', () => socket.destroy());
        upstream.end();
        if (head?.length) upstream.write(head);
      });
      await new Promise((resolve) => proxy.listen(HTTPS_PORT, '127.0.0.1', resolve));
      console.log(`[staging] listening ${BASE_URL}`);
    } else {
      console.log(`[staging] remote mode: ${BASE_URL}`);
    }

    // 5) 健康检查与页面
    let health = null;
    for (let i = 0; i < 60; i++) {
      try {
        const res = await request(`${BASE_URL}/health`);
        if (res.status === 200) { health = JSON.parse(res.body.toString()); break; }
      } catch {}
      await sleep(500);
    }
    if (!health) throw new Error('health check timeout');
    console.log('[staging] health:', JSON.stringify({ status: health.status, version: health.version, rtc: health.rtc }));

    const home = await request(`${BASE_URL}/`);
    if (home.status !== 200) throw new Error(`web status ${home.status}`);
    const privacy = await request(`${BASE_URL}/privacy`);
    if (privacy.status !== 200 || !privacy.body.toString().includes('隐私与 P2P')) {
      throw new Error('privacy page mismatch');
    }
    console.log('[staging] web + privacy OK');

    // 6) API：注册 Host、PIN、连接 Client、ICE 配置
    const reg = await post(`${BASE_URL}/api/v1/auth/register-host`, {
      name: 'staging-smoke-host',
      os: process.platform,
      version: '3.0.0',
    });
    if (!reg.json?.data?.token) throw new Error('register-host failed: ' + reg.status);
    const hostToken = reg.json.data.token;

    const pinRes = await post(`${BASE_URL}/api/v1/auth/generate-pin`, { expiresIn: 300 }, {
      Authorization: `Bearer ${hostToken}`,
    });
    const pin = pinRes.json?.data?.pin;
    if (!pin) throw new Error('generate-pin failed');

    const clientId = `staging-client-${Date.now()}`;
    const connect = await post(`${BASE_URL}/api/v1/auth/connect`, {
      pin,
      clientId,
      clientLabel: 'staging-smoke',
    });
    const sessionId = connect.json?.data?.sessionId;
    const cookie = connect.setCookies?.find((c) => c.startsWith('rb_access='));
    if (!sessionId || !cookie) throw new Error('connect failed');
    const accessToken = decodeURIComponent(cookie.split(';')[0].slice('rb_access='.length));

    const iceRes = await request(`${BASE_URL}/api/v1/network/ice-config`, {
      headers: { Authorization: `Bearer ${hostToken}` },
    });
    const ice = JSON.parse(iceRes.body.toString());
    if (iceRes.status !== 200) throw new Error('ice-config failed: ' + iceRes.status);
    console.log('[staging] ice-config:', JSON.stringify({
      policy: ice.data?.policy,
      turnEnabled: ice.data?.turnEnabled,
      servers: ice.data?.iceServers?.length,
    }));
    const expectTurn = process.env.SMOKE_EXPECT_TURN
      ? process.env.SMOKE_EXPECT_TURN === '1'
      : (local ? Boolean(coturnContainer) : true);
    if (expectTurn && !ice.data?.turnEnabled) {
      throw new Error('ICE config has no TURN (set SMOKE_EXPECT_TURN=0 to skip)');
    }

    // 7) WSS 控制面 + RTC_SIGNAL 双向转发
    const hostWs = await openWs(`${WS_BASE_URL}/ws?token=${encodeURIComponent(hostToken)}&type=host`);
    const clientWs = await openWs(`${WS_BASE_URL}/ws?token=${encodeURIComponent(accessToken)}&type=client`);
    // 等 Relay 完成注册（ACK 可能在 open 后立即到达，避免丢事件）
    await sleep(300);

    const offerSignalId = crypto.randomUUID();
    const hostGotOffer = waitMessage(hostWs, (m) => m.type === 'RTC_SIGNAL' && m.payload?.signalId === offerSignalId);
    clientWs.send(envelope('RTC_SIGNAL', {
      version: 1,
      kind: 'offer',
      sessionId,
      signalId: offerSignalId,
      description: { type: 'offer', sdp: 'v=0\r\n' },
      sentAt: Date.now(),
    }, sessionId));
    const hostOffer = await hostGotOffer;
    if (hostOffer.payload.clientId !== clientId || hostOffer.payload.sessionId !== sessionId) {
      throw new Error('relay did not inject trusted client/session');
    }

    const answerSignalId = crypto.randomUUID();
    const clientGotAnswer = waitMessage(clientWs, (m) => m.type === 'RTC_SIGNAL' && m.payload?.signalId === answerSignalId);
    hostWs.send(envelope('RTC_SIGNAL', {
      version: 1,
      kind: 'answer',
      sessionId,
      clientId,
      signalId: answerSignalId,
      description: { type: 'answer', sdp: 'v=0\r\n' },
      sentAt: Date.now(),
    }, sessionId));
    await clientGotAnswer;
    console.log('[staging] WSS + RTC_SIGNAL forwarding OK');

    // 8) WSS 二进制转发（文件块路径经 staging 代理）
    const binaryReceived = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('binary forward timeout')), 8000);
      hostWs.on('message', (data, isBinary) => {
        if (!isBinary) return;
        clearTimeout(timer);
        resolve(Buffer.from(data));
      });
    });
    const binaryPayload = crypto.randomBytes(1024);
    clientWs.send(binaryPayload);
    const forwarded = await binaryReceived;
    if (!forwarded.equals(binaryPayload)) throw new Error('binary payload mismatch');
    console.log('[staging] WSS binary forwarding OK');

    hostWs.close();
    clientWs.close();

    // 9) 浏览器 UI：零部署连接流程
    const pin2 = await post(`${BASE_URL}/api/v1/auth/generate-pin`, { expiresIn: 300 }, {
      Authorization: `Bearer ${hostToken}`,
    });
    const uiPin = pin2.json?.data?.pin;
    if (!uiPin) throw new Error('second PIN generation failed');

    const browser = await chromium.launch({
      headless: true,
      args: IGNORE_BROWSER_HTTPS ? ['--ignore-certificate-errors'] : [],
    });
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: IGNORE_BROWSER_HTTPS });
      const page = await context.newPage();
      page.on('console', (message) => {
        if (message.type() === 'error') console.log('[browser]', message.text());
      });
      page.on('websocket', (socket) => console.log('[browser] websocket', socket.url()));
      await page.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded' });
      // 等客户端 hydration 完成再输入/提交；否则点击发生在事件处理器挂载前，
      // 浏览器会走原生表单提交（页面重载）而不是调用 connect API。
      await page.waitForFunction(() => {
        const input = document.querySelector('#pin-input');
        return Boolean(input && Object.keys(input).some((key) => (
          key.startsWith('__reactFiber$') || key.startsWith('__reactProps$')
        )));
      }, null, { timeout: 30000 });
      await page.fill('#pin-input', uiPin);
      await page.fill('#client-label-input', 'staging-browser');
      await page.click('button[type="submit"]');
      await page.waitForURL(/\/dashboard/, { timeout: 20000 });
      try {
        await page.waitForFunction(
          () => document.body.innerText.includes('连接概览'),
          null,
          { timeout: 20000 },
        );
      } catch {
        const body = await page.textContent('body');
        throw new Error('dashboard did not render after browser connect: ' + (body || '').slice(0, 300));
      }
      console.log('[staging] browser UI connect OK');
      await context.close();
    } finally {
      await browser.close().catch(() => {});
    }

    console.log('[staging] PASS');
  } finally {
    for (const child of children) {
      try { child.kill(); } catch {}
    }
    if (coturnContainer) {
      try { spawnSync('docker', ['stop', coturnContainer], { stdio: 'ignore' }); } catch {}
    }
    try { proxy?.close?.(); } catch {}
    await sleep(300);
    for (const dir of [tempDir, hostTokenDir]) {
      if (!dir) continue;
      for (let i = 0; i < 5; i++) {
        try { fs.rmSync(dir, { recursive: true, force: true }); break; }
        catch { await sleep(100); }
      }
    }
  }
}

main().catch((err) => {
  console.error('[staging] FAIL:', err);
  process.exit(1);
});
