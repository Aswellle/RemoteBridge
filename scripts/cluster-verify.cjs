#!/usr/bin/env node
/**
 * 跨实例控制面验证：Host 连实例 A，Client 连实例 B，验证 Redis Pub/Sub
 * 能把控制消息路由到正确实例。
 *
 * 场景：
 *   1. Host WS  → server（实例 A）
 *   2. Client WS → server-b（实例 B），用 ws-ticket 建立
 *   3. Client 发 CMD_LIST_DIR → 经 cluster bus 到 A 上的 Host → RESP 回到 B 上的 Client
 *   4. 实例 A 上吊销会话 → 验证跨实例关闭 B 上的 Client
 *
 * 使用 Node 22+ 内置 WebSocket，无第三方依赖。
 *
 * 环境变量：
 *   A_BASE  实例 A 的 REST 基址（默认 http://server:3001）
 *   A_WS    实例 A 的 WS 基址（默认 ws://server:3001）
 *   B_BASE  实例 B 的 REST 基址（默认 http://server-b:3001）
 *   B_WS    实例 B 的 WS 基址（默认 ws://server-b:3001）
 *
 * 退出码：0 = 全部通过，1 = 有失败。
 */
const crypto = require('node:crypto');

const A_BASE = (process.env.A_BASE || 'http://server:3001').replace(/\/+$/, '');
const A_WS = (process.env.A_WS || 'ws://server:3001').replace(/\/+$/, '');
const B_BASE = (process.env.B_BASE || 'http://server-b:3001').replace(/\/+$/, '');
const B_WS = (process.env.B_WS || 'ws://server-b:3001').replace(/\/+$/, '');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

async function api(base, path, init = {}) {
  const res = await fetch(base + path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, headers: res.headers };
}

/** 极简 WS 封装：统一 JSON 消息队列 + 谓词等待 */
class WsClient {
  constructor(url) {
    this.url = url;
    this.queue = [];
    this.waiters = [];
    this.closed = null;
    this.ws = null;
  }

  open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error('ws open timeout: ' + this.url)), 15000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(this); });
      ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error('ws error: ' + (e?.message || 'unknown'))); });
      ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString()); } catch { return; }
        this._dispatch(msg);
      });
      ws.addEventListener('close', (ev) => {
        this.closed = ev.code;
        this.waiters.forEach((w) => w.reject(new Error('socket closed: ' + ev.code)));
        this.waiters = [];
      });
    });
  }

  _dispatch(msg) {
    for (let i = 0; i < this.waiters.length; i++) {
      const w = this.waiters[i];
      if (w.predicate(msg)) {
        this.waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(msg);
        return;
      }
    }
    this.queue.push(msg);
  }

  waitFor(predicate, timeoutMs = 15000) {
    const existing = this.queue.findIndex(predicate);
    if (existing >= 0) return Promise.resolve(this.queue.splice(existing, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.timer !== timer);
        reject(new Error('message timeout'));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }

  onMessage(handler) {
    this.handlers = this.handlers || [];
    this.handlers.push(handler);
    if (this.handlers.length === 1) {
      this.ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString()); } catch { return; }
        this.handlers.forEach((h) => h(msg));
      });
    }
  }

  close() {
    try { this.ws?.close(); } catch { /* ignore */ }
  }
}

async function main() {
  // ---- 1. 注册 Host 并连实例 A ----
  const reg = await api(A_BASE, '/api/v1/auth/register-host', {
    method: 'POST',
    body: JSON.stringify({ name: 'cluster-verify-host', os: 'linux', version: '1.0.0' }),
  });
  if ((reg.status !== 200 && reg.status !== 201) || !reg.body?.success) {
    throw new Error('register-host failed: ' + JSON.stringify(reg.body));
  }
  const hostToken = reg.body.data.token;
  console.log('[cluster] hostId =', reg.body.data.hostId);

  const hostWs = await new WsClient(`${A_WS}/ws?token=${encodeURIComponent(hostToken)}&type=host`).open();
  check('Host 连接到实例 A', true);

  const healthA = await api(A_BASE, '/health');
  const healthB = await api(B_BASE, '/health');
  const idA = healthA.body?.instance_id;
  const idB = healthB.body?.instance_id;
  check('两实例 instance_id 不同', !!idA && !!idB && idA !== idB, `A=${String(idA).slice(0, 8)} B=${String(idB).slice(0, 8)}`);

  // ---- 2. 生成 PIN，Client 在实例 B 连接 ----
  const pinRes = await api(A_BASE, '/api/v1/auth/generate-pin', {
    method: 'POST',
    headers: { Authorization: `Bearer ${hostToken}` },
    body: JSON.stringify({}),
  });
  if (pinRes.status !== 200 || !pinRes.body?.success) {
    throw new Error('generate-pin failed: ' + JSON.stringify(pinRes.body));
  }
  const pin = pinRes.body.data.pin;

  const clientId = 'cluster-verify-' + crypto.randomUUID();
  const conn = await api(B_BASE, '/api/v1/auth/connect', {
    method: 'POST',
    body: JSON.stringify({ pin, clientId, clientName: 'cluster-verify-client' }),
  });
  if (conn.status !== 200 || !conn.body?.success) {
    throw new Error('connect on instance B failed: ' + JSON.stringify(conn.body));
  }
  // 令牌只以 httpOnly cookie 下发
  const cookies = conn.headers.getSetCookie ? conn.headers.getSetCookie() : [];
  const accessCookie = cookies.find((c) => c.startsWith('rb_access='));
  const accessToken = accessCookie
    ? decodeURIComponent(accessCookie.split(';')[0].slice('rb_access='.length))
    : '';
  const sessionId = conn.body.data.sessionId;
  console.log('[cluster] sessionId =', sessionId, 'clientId =', clientId);
  check('Client 在实例 B 完成 PIN 连接（共享 DB）', !!accessToken && !!sessionId);

  // ---- 3. Client 用 ws-ticket 连实例 B ----
  const ticketRes = await api(B_BASE, '/api/v1/auth/ws-ticket', {
    headers: { Cookie: `rb_access=${encodeURIComponent(accessToken)}` },
  });
  if (ticketRes.status !== 200 || !ticketRes.body?.success) {
    throw new Error('ws-ticket on instance B failed: ' + JSON.stringify(ticketRes.body));
  }
  const ticket = ticketRes.body.data.ticket;
  const clientWs = await new WsClient(`${B_WS}/ws?ticket=${encodeURIComponent(ticket)}&type=client&ver=cluster-verify`).open();
  check('Client 连接到实例 B', true);

  await hostWs.waitFor((m) => m.type === 'CLIENT_JOINED', 15000)
    .then(() => check('CLIENT_JOINED 跨实例送达 Host', true))
    .catch(() => check('CLIENT_JOINED 跨实例送达 Host', false, '未在 15s 内收到'));

  // ---- 4. Client@B 发 CMD_LIST_DIR，Host@A 应答 ----
  const requestId = 'req-' + crypto.randomUUID();
  hostWs.onMessage((msg) => {
    if (msg.type === 'CMD_LIST_DIR') {
      hostWs.send({
        type: 'RESP_DIR_LIST',
        timestamp: Date.now(),
        payload: {
          ...msg.payload,
          requestId,
          success: true,
          entries: [{ name: 'cross-instance.txt', path: '/cross-instance.txt', type: 'file', size: 12, modifiedAt: Date.now(), extension: '.txt', isPreviewable: true, permission: 'download' }],
          parentPath: null,
        },
      });
    }
  });

  clientWs.send({ type: 'CMD_LIST_DIR', payload: { path: '/', requestId, clientId, sessionId }, timestamp: Date.now() });

  const dirResp = await clientWs.waitFor((m) => m.type === 'RESP_DIR_LIST', 20000).catch(() => null);
  check(
    'CMD_LIST_DIR 跨实例往返（Client@B → Host@A → Client@B）',
    !!dirResp && Array.isArray(dirResp.payload?.entries) && dirResp.payload.entries[0]?.name === 'cross-instance.txt',
    dirResp ? 'entries=' + dirResp.payload.entries.length : '无响应'
  );

  // ---- 5. 跨实例会话吊销 ----
  const revoke = await fetch(`${A_BASE}/api/v1/auth/revoke/${sessionId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${hostToken}` },
  });
  check('实例 A 上吊销会话', revoke.status === 200, 'status=' + revoke.status);

  const revokedMsg = await clientWs.waitFor((m) => m.type === 'SESSION_REVOKED', 15000).catch(() => null);
  check('SESSION_REVOKED 跨实例送达实例 B 上的 Client', !!revokedMsg);

  const closedCode = await new Promise((resolve) => {
    if (clientWs.closed !== null) return resolve(clientWs.closed);
    const timer = setTimeout(() => resolve(false), 8000);
    clientWs.ws.addEventListener('close', (ev) => { clearTimeout(timer); resolve(ev.code); });
  });
  check('实例 B 上的 Client 连接被关闭', closedCode !== false, 'close=' + JSON.stringify(closedCode));

  hostWs.close();
  clientWs.close();

  // ---- 汇总 ----
  const failed = results.filter((r) => !r.ok);
  console.log(`\n[cluster] ${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) {
    console.log('[cluster] 失败项:', failed.map((f) => f.name).join('; '));
    process.exit(1);
  }
  console.log('[cluster] PASS: 跨实例控制面路由已验证');
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('[cluster] ERROR:', err && err.message ? err.message : err);
  process.exit(1);
});
