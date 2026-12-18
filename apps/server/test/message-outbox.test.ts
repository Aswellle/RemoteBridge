/**
 * 消息 outbox：先落库再投递、幂等键去重、会话序号与已读标记
 *
 * 前置条件: 服务器已运行（默认 localhost:3099，由 globalSetup 自动拉起）
 */

import { describe, it, expect, beforeAll } from 'vitest';
import http from 'http';

const API_BASE = process.env.API_BASE || 'http://localhost:3099/api/v1';

function request(
  method: string,
  path: string,
  body?: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; data: any; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const fullUrl = API_BASE + path;
    const parsed = new URL(fullUrl);
    const options: http.RequestOptions = {
      method,
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk: Buffer) => (data += chunk));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode!, data: JSON.parse(data), headers: res.headers });
        } catch {
          resolve({ status: res.statusCode!, data, headers: res.headers });
        }
      });
    });

    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function extractCookie(cookies: string[] | undefined, name: string): string {
  const header = (cookies || []).find((c) => c.startsWith(name + '='));
  if (!header) return '';
  return decodeURIComponent(header.split(';')[0].slice(name.length + 1));
}

describe('消息 outbox', () => {
  let hostToken = '';
  let accessToken = '';
  let sessionId = '';

  beforeAll(async () => {
    const reg = await request('POST', '/auth/register-host', {
      name: 'MessageOutboxTestHost',
      os: 'linux',
      version: '1.0.0',
    });
    hostToken = reg.data.data.token;

    const pinRes = await request(
      'POST',
      '/auth/generate-pin',
      { expiresIn: 300 },
      { Authorization: `Bearer ${hostToken}` },
    );
    const connectRes = await request('POST', '/auth/connect', {
      pin: pinRes.data.data.pin,
      clientId: 'message-outbox-client-' + Date.now(),
      clientLabel: 'Message Outbox Test',
    });
    accessToken = extractCookie(connectRes.headers['set-cookie'], 'rb_access');
    sessionId = connectRes.data.data.sessionId;
  });

  it('assigns a monotonically increasing sequence per message', async () => {
    const first = await request('POST', `/messages/${sessionId}`, { content: 'one' }, {
      Authorization: `Bearer ${accessToken}`,
    });
    const second = await request('POST', `/messages/${sessionId}`, { content: 'two' }, {
      Authorization: `Bearer ${accessToken}`,
    });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(typeof first.data.data.seq).toBe('number');
    expect(second.data.data.seq).toBe(first.data.data.seq + 1);
  });

  it('returns only messages after the given cursor', async () => {
    const anchor = await request('POST', `/messages/${sessionId}`, { content: 'anchor' }, {
      Authorization: `Bearer ${accessToken}`,
    });
    const anchorSeq = anchor.data.data.seq;

    await request('POST', `/messages/${sessionId}`, { content: 'after-1' }, {
      Authorization: `Bearer ${accessToken}`,
    });
    await request('POST', `/messages/${sessionId}`, { content: 'after-2' }, {
      Authorization: `Bearer ${accessToken}`,
    });

    const res = await request(
      'GET',
      `/messages/${sessionId}?sinceSeq=${anchorSeq}`,
      undefined,
      { Authorization: `Bearer ${accessToken}` },
    );

    expect(res.status).toBe(200);
    const contents = (res.data.data as Array<{ content: string }>).map((m) => m.content);
    expect(contents).toEqual(['after-1', 'after-2']);
    // 增量结果按 seq 升序，客户端可直接作为 cursor 推进
    const seqs = (res.data.data as Array<{ seq?: number }>).map((m) => m.seq);
    expect(seqs.every((s) => typeof s === 'number' && s > anchorSeq)).toBe(true);
  });

  it('does not create a duplicate row for a repeated idempotency key', async () => {
    const key = 'idem-' + Date.now();
    const first = await request('POST', `/messages/${sessionId}`, {
      content: 'retried',
      idempotencyKey: key,
    }, { Authorization: `Bearer ${accessToken}` });
    const second = await request('POST', `/messages/${sessionId}`, {
      content: 'retried',
      idempotencyKey: key,
    }, { Authorization: `Bearer ${accessToken}` });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    // 重发命中同一行：序号相同，历史里也只有一条
    expect(second.data.data.seq).toBe(first.data.data.seq);
    expect(second.data.data.id).toBe(first.data.data.id);
  });

  it('marks host messages as read', async () => {
    const res = await request('POST', `/messages/${sessionId}/read`, undefined, {
      Authorization: `Bearer ${accessToken}`,
    });
    expect(res.status).toBe(200);
    expect(typeof res.data.data.updated).toBe('number');
  });

  it('rejects read requests from a host token', async () => {
    const res = await request('POST', `/messages/${sessionId}/read`, undefined, {
      Authorization: `Bearer ${hostToken}`,
    });
    expect(res.status).toBe(403);
  });
});
