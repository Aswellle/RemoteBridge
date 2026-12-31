/**
 * GET /hosts/:hostId/clients 在线状态归属回归测试。
 *
 * 同一 clientId 可以先后/同时连接到不同 Host（多会话）。Host A 的客户端列表
 * 只能把「当前连接确实属于 Host A 且绑定到该会话」的客户端标为在线，
 * 不能因为该 clientId 在别处在线就误报在线/泄露别处上报的版本号。
 */
import { afterAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { API_BASE, WS_BASE, createSession, post, postWithCookies, wait } from './helpers';

const sockets: WebSocket[] = [];

async function fetchClients(hostId: string, hostToken: string): Promise<any[]> {
  const res = await fetch(`${API_BASE}/hosts/${hostId}/clients`, {
    headers: { Authorization: `Bearer ${hostToken}` },
  });
  const body = await res.json();
  expect(body.success).toBe(true);
  return body.data;
}

describe('GET /hosts/:hostId/clients 在线状态按 Host/会话隔离', () => {
  afterAll(() => {
    for (const ws of sockets) ws.close();
  });

  it('客户端连接到 Host B 时，Host A 列表不显示在线', async () => {
    const sessionA = await createSession('host-clients-a');
    // 第二个 Host，复用同一 clientId 建立新会话
    const regB = await post('/auth/register-host', {
      name: 'host-clients-b-host',
      os: 'win32',
      version: '1.0.0',
    });
    const hostB = { hostId: regB.data.hostId as string, hostToken: regB.data.token as string };
    const pinB = await post('/auth/generate-pin', { expiresIn: 300 }, {
      Authorization: `Bearer ${hostB.hostToken}`,
    });
    const connB = await postWithCookies('/auth/connect', {
      pin: pinB.data.pin,
      clientId: sessionA.clientId,
      clientLabel: 'host-clients-b',
    });
    const sessionB = connB.data.data.sessionId as string;

    // 该客户端只连接 Host B（带版本上报）
    const ws = new WebSocket(
      `${WS_BASE}?token=${encodeURIComponent(connB.accessToken)}&type=client&ver=9.9.9`,
    );
    sockets.push(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await wait(250);

    // Host B 列表：在线，sessionId 为在线会话，带版本号
    const clientsB = await fetchClients(hostB.hostId, hostB.hostToken);
    const entryB = clientsB.find((c) => c.clientId === sessionA.clientId);
    expect(entryB).toBeTruthy();
    expect(entryB.online).toBe(true);
    expect(entryB.sessionId).toBe(sessionB);
    expect(entryB.version).toBe('9.9.9');

    // Host A 列表：同一 clientId 的会话不应被标为在线，也不应带出 Host B 的版本号
    const clientsA = await fetchClients(sessionA.hostId, sessionA.hostToken);
    const entryA = clientsA.find((c) => c.clientId === sessionA.clientId);
    expect(entryA).toBeTruthy();
    expect(entryA.online).toBe(false);
    expect(entryA.version).toBeUndefined();
  });
});
