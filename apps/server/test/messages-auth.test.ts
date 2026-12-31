/**
 * GET/POST /messages/:sessionId 鉴权边界测试 (P0-1)
 * 验证: refresh token 不能当作 messages API 凭据；会话被吊销后旧 access token 立即失效
 *
 * 前置条件: 服务器已运行（默认 localhost:3099）
 * 运行: pnpm --filter @remotebridge/server test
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

// 从 Set-Cookie 中取指定 cookie 的值（02a-S11 之后 /auth/connect 不再在 body 回显 token）
function extractCookie(setCookie: string | string[] | undefined, name: string): string {
  const headers = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const header = headers.find((c) => c.startsWith(`${name}=`));
  if (!header) throw new Error(`Set-Cookie 中未找到 ${name}`);
  return decodeURIComponent(header.split(';')[0].slice(name.length + 1));
}

describe('GET/POST /messages/:sessionId — 鉴权边界 (P0-1)', () => {
  let hostToken = '';
  let hostId = '';
  let accessToken = '';
  let refreshToken = '';
  let sessionId = '';
  let clientId = '';

  beforeAll(async () => {
    const reg = await request('POST', '/auth/register-host', {
      name: 'MessagesAuthTestHost',
      os: 'linux',
      version: '1.0.0',
    });
    hostToken = reg.data.data.token;
    hostId = reg.data.data.hostId;

    const pinRes = await request(
      'POST',
      '/auth/generate-pin',
      { expiresIn: 300 },
      { Authorization: `Bearer ${hostToken}` },
    );
    const pin = pinRes.data.data.pin;

    clientId = 'messages-auth-test-client-' + Date.now();
    const connectRes = await request('POST', '/auth/connect', {
      pin,
      clientId,
      clientLabel: 'Messages Auth Test',
    });
    accessToken = extractCookie(connectRes.headers['set-cookie'], 'rb_access');
    refreshToken = extractCookie(connectRes.headers['set-cookie'], 'rb_refresh');
    sessionId = connectRes.data.data.sessionId;
  });

  it('自建 Host 冒用 victim clientId 连接后，不能读写 victim 的会话', async () => {
    // 攻击者注册自己的 Host，并用 victim 的 clientId 连接拿到合法令牌
    const attackerReg = await request('POST', '/auth/register-host', {
      name: 'MessagesAuthAttackerHost',
      os: 'linux',
      version: '1.0.0',
    });
    const attackerHostToken = attackerReg.data.data.token;
    const attackerPin = (await request('POST', '/auth/generate-pin', { expiresIn: 300 }, {
      Authorization: `Bearer ${attackerHostToken}`,
    })).data.data.pin;
    const attackerConnect = await request('POST', '/auth/connect', {
      pin: attackerPin,
      clientId,
      clientLabel: 'Attacker',
    });
    expect(attackerConnect.status).toBe(200);
    const attackerAccess = extractCookie(attackerConnect.headers['set-cookie'], 'rb_access');

    const getVictim = await request('GET', `/messages/${sessionId}`, undefined, {
      Authorization: `Bearer ${attackerAccess}`,
    });
    expect(getVictim.status).toBe(403);
    expect(getVictim.data.error?.code).toBe('FORBIDDEN');

    const postVictim = await request('POST', `/messages/${sessionId}`, { content: 'injected' }, {
      Authorization: `Bearer ${attackerAccess}`,
    });
    expect(postVictim.status).toBe(403);

    const readVictim = await request('POST', `/messages/${sessionId}/read`, {}, {
      Authorization: `Bearer ${attackerAccess}`,
    });
    expect(readVictim.status).toBe(403);
  });

  it('合法 access token 可正常读取消息历史', async () => {
    const res = await request('GET', `/messages/${sessionId}`, undefined, {
      Authorization: `Bearer ${accessToken}`,
    });
    expect(res.status).toBe(200);
    expect(res.data.success).toBe(true);
  });

  it('拒绝将 refresh token 当作 messages API 凭据 (GET)', async () => {
    const res = await request('GET', `/messages/${sessionId}`, undefined, {
      Authorization: `Bearer ${refreshToken}`,
    });
    expect(res.status).toBe(401);
    expect(res.data.error?.code).toBe('INVALID_TOKEN');
  });

  it('拒绝将 refresh token 当作 messages API 凭据 (POST)', async () => {
    const res = await request('POST', `/messages/${sessionId}`, { content: 'hi' }, {
      Authorization: `Bearer ${refreshToken}`,
    });
    expect(res.status).toBe(401);
    expect(res.data.error?.code).toBe('INVALID_TOKEN');
  });

  it('会话吊销后，旧 access token 读取消息历史返回 403 SESSION_REVOKED', async () => {
    const revoke = await request(
      'DELETE',
      `/auth/revoke/${sessionId}`,
      undefined,
      { Authorization: `Bearer ${hostToken}` },
    );
    expect(revoke.data.success).toBe(true);

    const res = await request('GET', `/messages/${sessionId}`, undefined, {
      Authorization: `Bearer ${accessToken}`,
    });
    expect(res.status).toBe(403);
    expect(res.data.error?.code).toBe('SESSION_REVOKED');
  });

  it('会话吊销后，旧 access token 通过 POST 发送消息也返回 403 SESSION_REVOKED', async () => {
    const res = await request('POST', `/messages/${sessionId}`, { content: 'hi' }, {
      Authorization: `Bearer ${accessToken}`,
    });
    expect(res.status).toBe(403);
    expect(res.data.error?.code).toBe('SESSION_REVOKED');
  });

  it('会话吊销后，旧 access token 不能继续访问历史/安全日志/主机状态', async () => {
    const history = await request('GET', '/messages/client/history', undefined, {
      Authorization: `Bearer ${accessToken}`,
    });
    expect(history.status).toBe(403);
    expect(history.data.error?.code).toBe('SESSION_REVOKED');

    const logs = await request('GET', '/security-logs', undefined, {
      Authorization: `Bearer ${accessToken}`,
    });
    expect(logs.status).toBe(401);

    const status = await request('GET', `/hosts/${hostId}/status`, undefined, {
      Authorization: `Bearer ${accessToken}`,
    });
    expect(status.status).toBe(401);
  });
});

describe('POST /messages/:sessionId — 消息类型枚举校验 (01a-M5)', () => {
  let hostToken = '';
  let accessToken = '';
  let sessionId = '';

  beforeAll(async () => {
    const reg = await request('POST', '/auth/register-host', {
      name: 'MessagesTypeTestHost',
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
    const pin = pinRes.data.data.pin;

    const connectRes = await request('POST', '/auth/connect', {
      pin,
      clientId: 'messages-type-test-client-' + Date.now(),
      clientLabel: 'Messages Type Test',
    });
    accessToken = extractCookie(connectRes.headers['set-cookie'], 'rb_access');
    sessionId = connectRes.data.data.sessionId;
  });

  it('合法 type（text）正常入库并回显', async () => {
    const res = await request('POST', `/messages/${sessionId}`, { content: 'ok', type: 'text' }, {
      Authorization: `Bearer ${accessToken}`,
    });
    expect(res.status).toBe(201);
    expect(res.data.data.type).toBe('text');
  });

  it('拒绝未注册的消息类型（fail-closed，返回 400 INVALID_TYPE）', async () => {
    const res = await request('POST', `/messages/${sessionId}`, { content: 'x', type: 'javascript' }, {
      Authorization: `Bearer ${accessToken}`,
    });
    expect(res.status).toBe(400);
    expect(res.data.error?.code).toBe('INVALID_TYPE');
  });

  it('拒绝 file 类型（REST 回退始终以 MSG_TEXT 语义推送，file 行只能由文件传输路径写入）', async () => {
    const res = await request('POST', `/messages/${sessionId}`, { content: 'x', type: 'file' }, {
      Authorization: `Bearer ${accessToken}`,
    });
    expect(res.status).toBe(400);
    expect(res.data.error?.code).toBe('INVALID_TYPE');
  });

  it('拒绝 notification 类型（REST 无推送载荷语义）', async () => {
    const res = await request('POST', `/messages/${sessionId}`, { content: 'x', type: 'notification' }, {
      Authorization: `Bearer ${accessToken}`,
    });
    expect(res.status).toBe(400);
    expect(res.data.error?.code).toBe('INVALID_TYPE');
  });

  it('接受 system 类型', async () => {
    const res = await request('POST', `/messages/${sessionId}`, { content: '维护通知', type: 'system' }, {
      Authorization: `Bearer ${accessToken}`,
    });
    expect(res.status).toBe(201);
    expect(res.data.data.type).toBe('system');
  });

  it('拒绝大小写变体（TEXT）', async () => {
    const res = await request('POST', `/messages/${sessionId}`, { content: 'x', type: 'TEXT' }, {
      Authorization: `Bearer ${accessToken}`,
    });
    expect(res.status).toBe(400);
    expect(res.data.error?.code).toBe('INVALID_TYPE');
  });

  it('拒绝空字符串 type', async () => {
    const res = await request('POST', `/messages/${sessionId}`, { content: 'x', type: '' }, {
      Authorization: `Bearer ${accessToken}`,
    });
    expect(res.status).toBe(400);
    expect(res.data.error?.code).toBe('INVALID_TYPE');
  });
});
