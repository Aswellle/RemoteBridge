/**
 * RTC 信令 Broker 端到端测试。
 *
 * 使用独立 relay（RTC_SIGNALING_ENABLED=true，收紧 candidate/速率配额），
 * 验证 session-scoped 转发、跨 session/跨 Host 拒绝、去重、限额与吊销。
 * 信令不落库：测试最后通过消息历史接口确认没有 SDP/candidate 内容。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function getFreePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

function checkHealth(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/health', timeout: 1000 },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForHealth(port: number, logs: string[], timeoutMs = 20000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await checkHealth(port)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`rtc-signaling relay :${port} 启动超时:\n${logs.join('')}`);
}

interface TestSession {
  hostId: string;
  hostToken: string;
  clientId: string;
  sessionId: string;
  accessToken: string;
}

let apiBase = '';
let wsBase = '';
let relayProcess: ChildProcess | null = null;
let tempDataDir: string | null = null;
let sessionA: TestSession;
let sessionB: TestSession;
let hostA: WebSocket;
let clientA: WebSocket;
let hostB: WebSocket;
let clientB: WebSocket;

async function apiPost(
  urlPath: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<any> {
  const res = await fetch(apiBase + urlPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return res.json();
}

function extractCookie(setCookies: string[], name: string): string {
  const header = setCookies.find((c) => c.startsWith(`${name}=`));
  if (!header) throw new Error(`Set-Cookie 中未找到 ${name}`);
  return decodeURIComponent(header.split(';')[0].slice(name.length + 1));
}

async function createSession(namePrefix: string): Promise<TestSession> {
  const reg = await apiPost('/auth/register-host', {
    name: `${namePrefix}-host`,
    os: 'win32',
    version: '1.0.0',
  });
  const { hostId, token: hostToken } = reg.data;

  const pinResp = await apiPost(
    '/auth/generate-pin',
    { expiresIn: 300 },
    { Authorization: `Bearer ${hostToken}` },
  );
  const clientId = `${namePrefix}-client-${Date.now()}`;

  const res = await fetch(`${apiBase}/auth/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: pinResp.data.pin, clientId, clientLabel: namePrefix }),
  });
  const setCookies = res.headers.getSetCookie();
  const conn = await res.json();
  return {
    hostId,
    hostToken,
    clientId,
    sessionId: conn.data.sessionId,
    accessToken: extractCookie(setCookies, 'rb_access'),
  };
}

function openWs(token: string, type: 'host' | 'client'): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}?token=${token}&type=${type}`);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function waitForMessage(
  ws: WebSocket,
  predicate: (msg: any) => boolean,
  timeoutMs = 5000,
  timeoutMsg = '等待消息超时',
): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', handler);
      reject(new Error(timeoutMsg));
    }, timeoutMs);
    const handler = (data: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(data.toString());
        if (predicate(msg)) {
          clearTimeout(timer);
          ws.off('message', handler);
          resolve(msg);
        }
      } catch {
        // ignore non-JSON
      }
    };
    ws.on('message', handler);
  });
}

function waitForClose(ws: WebSocket, timeoutMs = 5000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待连接关闭超时')), timeoutMs);
    ws.on('error', () => {});
    ws.on('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function collectRtcSignals(ws: WebSocket): { payloads: any[]; stop: () => void } {
  const payloads: any[] = [];
  const handler = (data: WebSocket.RawData) => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'RTC_SIGNAL') payloads.push(msg.payload);
    } catch {
      // ignore
    }
  };
  ws.on('message', handler);
  return { payloads, stop: () => ws.off('message', handler) };
}

function sendSignal(ws: WebSocket, payload: Record<string, unknown>): void {
  ws.send(JSON.stringify({
    id: randomUUID(),
    type: 'RTC_SIGNAL',
    payload,
    timestamp: Date.now(),
    ...(typeof payload.sessionId === 'string' ? { sessionId: payload.sessionId } : {}),
  }));
}

function offerPayload(sessionId: string, signalId: string, extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    kind: 'offer',
    sessionId,
    signalId,
    description: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' },
    sentAt: Date.now(),
    ...extra,
  };
}

function candidatePayload(sessionId: string, signalId: string, extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    kind: 'ice-candidate',
    sessionId,
    signalId,
    candidate: { candidate: 'candidate:1 1 UDP 2122252543 192.0.2.1 50000 typ host', sdpMid: '0', sdpMLineIndex: 0 },
    sentAt: Date.now(),
    ...extra,
  };
}

beforeAll(async () => {
  const port = await getFreePort();
  apiBase = `http://127.0.0.1:${port}/api/v1`;
  wsBase = `ws://127.0.0.1:${port}/ws`;
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-rtc-signal-'));

  const serverRoot = path.resolve(__dirname, '..');
  const tsxCli = path.join(serverRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const logs: string[] = [];

  relayProcess = spawn(process.execPath, [tsxCli, 'src/index.ts'], {
    cwd: serverRoot,
    env: {
      ...process.env,
      RELAY_PORT: String(port),
      RELAY_HOST: '127.0.0.1',
      RB_DATA_DIR: tempDataDir,
      JWT_SECRET: 'r'.repeat(48),
      JWT_REFRESH_SECRET: 's'.repeat(48),
      RL_REGISTER_MAX: '100',
      RL_AUTH_MAX: '100',
      RTC_SIGNALING_ENABLED: 'true',
      RTC_SIGNAL_RATE_PER_MIN: '60',
      RTC_SIGNAL_BURST: '30',
      RTC_SIGNAL_MAX_CANDIDATES_PER_SESSION: '3',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  relayProcess.stdout?.on('data', (c) => logs.push(c.toString()));
  relayProcess.stderr?.on('data', (c) => logs.push(c.toString()));
  await waitForHealth(port, logs);

  sessionA = await createSession('rtc-a');
  sessionB = await createSession('rtc-b');

  hostA = await openWs(sessionA.hostToken, 'host');
  clientA = await openWs(sessionA.accessToken, 'client');
  hostB = await openWs(sessionB.hostToken, 'host');
  clientB = await openWs(sessionB.accessToken, 'client');
}, 40000);

afterAll(async () => {
  for (const ws of [hostA, clientA, hostB, clientB]) {
    try {
      ws?.close();
    } catch {
      // ignore
    }
  }
  if (relayProcess) {
    const proc = relayProcess;
    await new Promise<void>((resolve) => {
      proc.once('exit', () => resolve());
      proc.kill();
    });
    relayProcess = null;
  }
  if (tempDataDir) {
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(tempDataDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    tempDataDir = null;
  }
}, 15000);

describe('RTC signaling broker', () => {
  it('routes a client offer to its host and injects the trusted clientId', async () => {
    const received = waitForMessage(
      hostA,
      (m) => m.type === 'RTC_SIGNAL' && m.payload?.signalId === 'sig-offer',
      5000,
      'Host 未收到 offer',
    );
    sendSignal(clientA, offerPayload(sessionA.sessionId, 'sig-offer', { clientId: 'spoofed-client' }));

    const msg = await received;
    expect(msg.payload.sessionId).toBe(sessionA.sessionId);
    expect(msg.payload.clientId).toBe(sessionA.clientId);
    expect(msg.payload.kind).toBe('offer');
    expect(msg.payload.description.type).toBe('offer');
  });

  it('routes host answer and candidate to the addressed client', async () => {
    const answerPromise = waitForMessage(
      clientA,
      (m) => m.type === 'RTC_SIGNAL' && m.payload?.signalId === 'sig-answer',
      5000,
      'Client 未收到 answer',
    );
    sendSignal(hostA, {
      version: 1,
      kind: 'answer',
      sessionId: sessionA.sessionId,
      clientId: sessionA.clientId,
      signalId: 'sig-answer',
      description: { type: 'answer', sdp: 'v=0\r\na=recvonly\r\n' },
      sentAt: Date.now(),
    });
    const answer = await answerPromise;
    expect(answer.payload.sessionId).toBe(sessionA.sessionId);
    expect(answer.payload.clientId).toBe(sessionA.clientId);

    const candidatePromise = waitForMessage(
      clientA,
      (m) => m.type === 'RTC_SIGNAL' && m.payload?.signalId === 'sig-candidate-host',
      5000,
      'Client 未收到 candidate',
    );
    sendSignal(hostA, candidatePayload(sessionA.sessionId, 'sig-candidate-host', {
      clientId: sessionA.clientId,
    }));
    const candidate = await candidatePromise;
    expect(candidate.payload.candidate.candidate).toContain('typ host');
  });

  it('rejects a client signal whose sessionId does not match its connection', async () => {
    const hostCollector = collectRtcSignals(hostA);
    const errorPromise = waitForMessage(
      clientA,
      (m) => m.type === 'ERROR' && m.payload?.code === 'RTC_SESSION_MISMATCH',
      5000,
      '未返回 RTC_SESSION_MISMATCH',
    );

    sendSignal(clientA, offerPayload(sessionB.sessionId, 'sig-cross-session'));
    await errorPromise;
    await wait(150);
    hostCollector.stop();
    expect(hostCollector.payloads.some((p) => p.signalId === 'sig-cross-session')).toBe(false);
  });

  it('rejects a host signal addressed to a client of another host', async () => {
    const clientCollector = collectRtcSignals(clientB);
    const errorPromise = waitForMessage(
      hostA,
      (m) => m.type === 'ERROR' && m.payload?.code === 'RTC_TARGET_UNAVAILABLE',
      5000,
      '未返回 RTC_TARGET_UNAVAILABLE',
    );

    sendSignal(hostA, candidatePayload(sessionB.sessionId, 'sig-cross-host', {
      clientId: sessionB.clientId,
    }));
    await errorPromise;
    await wait(150);
    clientCollector.stop();
    expect(clientCollector.payloads.some((p) => p.signalId === 'sig-cross-host')).toBe(false);
  });

  it('rejects a host signal without a target clientId', async () => {
    const errorPromise = waitForMessage(
      hostA,
      (m) => m.type === 'ERROR' && m.payload?.code === 'RTC_TARGET_REQUIRED',
      5000,
      '未返回 RTC_TARGET_REQUIRED',
    );
    sendSignal(hostA, {
      version: 1,
      kind: 'ice-complete',
      sessionId: sessionA.sessionId,
      signalId: 'sig-no-target',
      sentAt: Date.now(),
    });
    await errorPromise;
  });

  it('deduplicates the same signalId within the window', async () => {
    const hostCollector = collectRtcSignals(hostA);
    sendSignal(clientA, {
      version: 1,
      kind: 'ice-complete',
      sessionId: sessionA.sessionId,
      signalId: 'sig-dup',
      sentAt: Date.now(),
    });
    sendSignal(clientA, {
      version: 1,
      kind: 'ice-complete',
      sessionId: sessionA.sessionId,
      signalId: 'sig-dup',
      sentAt: Date.now(),
    });

    await wait(300);
    hostCollector.stop();
    expect(hostCollector.payloads.filter((p) => p.signalId === 'sig-dup')).toHaveLength(1);
  });

  it('enforces the per-session candidate limit', async () => {
    const hostCollector = collectRtcSignals(hostA);
    const errorPromise = waitForMessage(
      clientA,
      (m) => m.type === 'ERROR' && m.payload?.code === 'RTC_CANDIDATE_LIMIT',
      5000,
      '未返回 RTC_CANDIDATE_LIMIT',
    );

    for (let i = 1; i <= 4; i++) {
      sendSignal(clientA, candidatePayload(sessionA.sessionId, `sig-cand-${i}`));
    }

    await errorPromise;
    await wait(150);
    hostCollector.stop();
    expect(hostCollector.payloads.filter((p) => p.kind === 'ice-candidate')).toHaveLength(3);
  });

  it('rejects an oversized SDP before routing', async () => {
    const errorPromise = waitForMessage(
      clientA,
      (m) => m.type === 'ERROR' && m.payload?.code === 'INVALID_PAYLOAD',
      5000,
      '未返回 INVALID_PAYLOAD',
    );
    sendSignal(clientA, offerPayload(sessionA.sessionId, 'sig-big-sdp', {
      description: { type: 'offer', sdp: 'x'.repeat(64 * 1024 + 1) },
    }));
    await errorPromise;
  });

  it('rate-limits signaling bursts per connection', async () => {
    const errorPromise = waitForMessage(
      clientB,
      (m) => m.type === 'ERROR' && m.payload?.code === 'RTC_RATE_LIMITED',
      5000,
      '未返回 RTC_RATE_LIMITED',
    );
    for (let i = 0; i < 31; i++) {
      sendSignal(clientB, {
        version: 1,
        kind: 'ice-complete',
        sessionId: sessionB.sessionId,
        signalId: `sig-rate-${i}`,
        sentAt: Date.now(),
      });
    }
    await errorPromise;
  });

  it('does not persist signaling payloads in message history', async () => {
    const res = await fetch(`${apiBase}/messages/${sessionA.sessionId}?limit=100`, {
      headers: { Authorization: `Bearer ${sessionA.accessToken}` },
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(Array.isArray(body.data)).toBe(true);
    for (const message of body.data) {
      expect(String(message.content)).not.toContain('v=0');
      expect(String(message.content)).not.toContain('candidate:');
    }
  });

  it('rejects signaling for a revoked session', async () => {
    const closePromise = waitForClose(clientA, 5000);
    const revoke = await fetch(`${apiBase}/auth/revoke/${sessionA.sessionId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${sessionA.hostToken}` },
    });
    expect(revoke.ok).toBe(true);

    const closeCode = await closePromise;
    expect(closeCode).toBe(4003);

    const errorPromise = waitForMessage(
      hostA,
      (m) => m.type === 'ERROR' && m.payload?.code === 'RTC_SESSION_REVOKED',
      5000,
      '未返回 RTC_SESSION_REVOKED',
    );
    sendSignal(hostA, {
      version: 1,
      kind: 'ice-complete',
      sessionId: sessionA.sessionId,
      clientId: sessionA.clientId,
      signalId: 'sig-revoked',
      sentAt: Date.now(),
    });
    await errorPromise;
  });
});
