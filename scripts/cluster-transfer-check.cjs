#!/usr/bin/env node
/**
 * 跨实例传输行为验证：确认 Host 落在另一实例时给出明确错误，而不是静默失败。
 *
 * 场景：
 *   1. Host 连实例 A，确认 A 上代理路径正常（Host 在本地）
 *   2. 在实例 B 上调用代理路由，Host 在 A → 必须返回 HOST_ON_OTHER_INSTANCE
 *   3. Client 连实例 B 并上传，Host 在 A → 必须收到 RESP_UPLOAD_ERROR(HOST_UNAVAILABLE)
 *   4. 停掉 Host 后，实例 A 上应返回 HOST_OFFLINE（区分于上面的 503）
 *
 * 环境变量：
 *   A_BASE / A_WS  实例 A（默认 http://server:3001 / ws://server:3001）
 *   B_BASE / B_WS  实例 B（默认 http://server-b:3001 / ws://server-b:3001）
 *
 * 退出码：0 = 全部符合预期，1 = 有偏差。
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
      const timer = setTimeout(() => reject(new Error('ws open timeout')), 15000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(this); });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('ws error')); });
      ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString()); } catch { return; }
        this._dispatch(msg);
      });
      ws.addEventListener('close', (ev) => {
        this.closed = ev.code;
        this.waiters.forEach((w) => w.reject(new Error('closed')));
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
    const idx = this.queue.findIndex(predicate);
    if (idx >= 0) return Promise.resolve(this.queue.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.timer !== timer);
        reject(new Error('message timeout'));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  send(obj) { this.ws.send(JSON.stringify(obj)); }
  close() { try { this.ws?.close(); } catch { /* ignore */ } }
}

/**
 * 构造一个上传二进制帧，布局与 encodeUploadChunkFrame 一致：
 *   version(1) | flags(1) | transferIdLen(2) | transferId | seq(4) | dataLen(4) | payload
 * 注意头部只有 4 字节，transferId 紧跟在后面。
 */
function buildUploadFrame(uploadId, seq, data, eof = false) {
  const idBuf = Buffer.from(uploadId, 'ascii');
  const header = Buffer.alloc(4);
  header.writeUInt8(1, 0);                       // version
  header.writeUInt8(eof ? 1 : 0, 1);             // flags
  header.writeUInt16BE(idBuf.length, 2);         // transferIdLen
  const seqBuf = Buffer.alloc(4);
  seqBuf.writeUInt32BE(seq, 0);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  return Buffer.concat([header, idBuf, seqBuf, lenBuf, data]);
}

async function main() {
  // ---- Host 连实例 A ----
  const reg = await api(A_BASE, '/api/v1/auth/register-host', {
    method: 'POST',
    body: JSON.stringify({ name: 'xfer-check-host', os: 'linux', version: '1.0.0' }),
  });
  if (!reg.body?.success) throw new Error('register-host failed: ' + JSON.stringify(reg.body));
  const hostToken = reg.body.data.token;
  const hostId = reg.body.data.hostId;
  console.log('[xfer] hostId =', hostId);

  const hostWs = await new WsClient(`${A_WS}/ws?token=${encodeURIComponent(hostToken)}&type=host`).open();
  check('Host 连接到实例 A', true);

  // 等归属表写入
  await new Promise((r) => setTimeout(r, 800));

  // ---- PIN + Client 连实例 B ----
  const pinRes = await api(A_BASE, '/api/v1/auth/generate-pin', {
    method: 'POST',
    headers: { Authorization: `Bearer ${hostToken}` },
    body: JSON.stringify({}),
  });
  const pin = pinRes.body?.data?.pin;
  if (!pin) throw new Error('generate-pin failed');

  const clientId = 'xfer-check-' + crypto.randomUUID();
  const conn = await api(B_BASE, '/api/v1/auth/connect', {
    method: 'POST',
    body: JSON.stringify({ pin, clientId, clientName: 'xfer-check' }),
  });
  if (!conn.body?.success) throw new Error('connect failed: ' + JSON.stringify(conn.body));
  const cookies = conn.headers.getSetCookie ? conn.headers.getSetCookie() : [];
  const accessCookie = cookies.find((c) => c.startsWith('rb_access='));
  const accessToken = accessCookie
    ? decodeURIComponent(accessCookie.split(';')[0].slice('rb_access='.length))
    : '';
  const sessionId = conn.body.data.sessionId;

  const ticketRes = await api(B_BASE, '/api/v1/auth/ws-ticket', {
    headers: { Cookie: `rb_access=${encodeURIComponent(accessToken)}` },
  });
  const ticket = ticketRes.body?.data?.ticket;
  const clientWs = await new WsClient(`${B_WS}/ws?ticket=${encodeURIComponent(ticket)}&type=client&ver=xfer-check`).open();
  check('Client 连接到实例 B', true);

  // ---- 1. 实例 B 上的代理路由：Host 在 A → HOST_ON_OTHER_INSTANCE ----
  const proxyOnB = await api(B_BASE, `/api/v1/proxy/download/${sessionId}?filePath=/tmp/x.txt`, {
    headers: { Cookie: `rb_access=${encodeURIComponent(accessToken)}` },
  });
  const proxyCodeB = proxyOnB.body?.error?.code;
  check(
    '实例 B 代理请求返回 HOST_ON_OTHER_INSTANCE',
    proxyOnB.status === 503 && proxyCodeB === 'HOST_ON_OTHER_INSTANCE',
    `status=${proxyOnB.status} code=${proxyCodeB}`
  );

  // ---- 2. Client 在 B 上传，Host 在 A → RESP_UPLOAD_ERROR(HOST_UNAVAILABLE) ----
  const uploadId = 'xfer-upload-' + crypto.randomUUID();
  clientWs.send({
    type: 'UPLOAD_START',
    payload: {
      uploadId,
      fileName: 'xfer-check.txt',
      mimeType: 'text/plain',
      category: 'documents',
      totalSize: 16,
      conflictPolicy: 'rename',
      resumable: false,
      clientId,
      sessionId,
    },
    timestamp: Date.now(),
  });
  // 二进制帧无法跨实例，应立即收到错误而不是等到超时
  clientWs.ws.send(buildUploadFrame(uploadId, 0, Buffer.alloc(16, 0x41), true));

  const uploadErr = await clientWs
    .waitFor((m) => m.type === 'RESP_UPLOAD_ERROR' && m.payload?.uploadId === uploadId, 12000)
    .catch(() => null);
  check(
    '跨实例上传收到 RESP_UPLOAD_ERROR(HOST_UNAVAILABLE)',
    !!uploadErr && uploadErr.payload?.code === 'HOST_UNAVAILABLE',
    uploadErr ? `code=${uploadErr.payload?.code}` : '无响应（会一直等到超时）'
  );

  // ---- 3. 断开 Host 后，实例 A 上的代理请求应返回 HOST_OFFLINE ----
  hostWs.close();
  await new Promise((r) => setTimeout(r, 1200));

  const proxyOnA = await api(A_BASE, `/api/v1/proxy/download/${sessionId}?filePath=/tmp/x.txt`, {
    headers: { Cookie: `rb_access=${encodeURIComponent(accessToken)}` },
  });
  const proxyCodeA = proxyOnA.body?.error?.code;
  check(
    'Host 断开后实例 A 返回 HOST_OFFLINE（区别于 HOST_ON_OTHER_INSTANCE）',
    proxyOnA.status === 502 && proxyCodeA === 'HOST_OFFLINE',
    `status=${proxyOnA.status} code=${proxyCodeA}`
  );

  clientWs.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n[xfer] ${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) {
    console.log('[xfer] 失败项:', failed.map((f) => f.name).join('; '));
    process.exit(1);
  }
  console.log('[xfer] PASS: 跨实例传输给出明确错误，且与真离线可区分');
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('[xfer] ERROR:', err && err.message ? err.message : err);
  process.exit(1);
});
