/**
 * Host 重连后的在线客户端快照（CLIENT_JOINED resync）回归测试。
 *
 * Host 重连/重启后，Relay 需要把当前仍在线的 Client 以 resync 标记补发给新 Host 连接，
 * 否则 Host 端托盘在线数等视图会一直为 0，直到客户端重新连接。
 */
import { afterAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  createSession,
  openWs,
  waitForMessage,
  WS_BASE,
  type TestSession,
} from './helpers';

function collect(ws: WebSocket): any[] {
  const messages: any[] = [];
  ws.on('message', (data) => {
    try {
      messages.push(JSON.parse(data.toString()));
    } catch {
      // 忽略非 JSON 帧
    }
  });
  return messages;
}

describe('Host 重连在线客户端重同步', () => {
  let session: TestSession;
  const sockets: WebSocket[] = [];

  afterAll(() => {
    for (const ws of sockets) ws.close();
  });

  it('Host 重连后收到带 resync 标记的 CLIENT_JOINED 快照，新客户端加入不带该标记', async () => {
    session = await createSession('resync');

    // 首个 Host 连接后 Client 正常加入
    const host1 = await openWs(session.hostToken, 'host');
    sockets.push(host1);
    collect(host1);
    const client1 = await openWs(session.accessToken, 'client');
    sockets.push(client1);
    collect(client1);
    const firstJoin = await waitForMessage(
      host1,
      (m) => m.type === 'CLIENT_JOINED' && m.payload?.clientId === session.clientId,
      3000,
    );
    expect(firstJoin.payload.resync).toBeUndefined();

    // 模拟 Host 重连：关闭旧 Host 连接，建立新 Host 连接
    host1.close();
    await new Promise((r) => setTimeout(r, 100));
    // resync 快照可能紧跟在握手 ACK 之后到达；必须在 open 之前挂监听，
    // 否则 waitForMessage 可能错过已经到达的消息（时序 flaky）。
    const host2 = new WebSocket(`${WS_BASE}?token=${session.hostToken}&type=host`);
    sockets.push(host2);
    const resyncedPromise = waitForMessage(
      host2,
      (m) => m.type === 'CLIENT_JOINED' && m.payload?.clientId === session.clientId,
      3000,
      '等待 Host 重连后的 CLIENT_JOINED resync 快照超时',
    );
    await new Promise<void>((resolve, reject) => {
      host2.once('open', () => resolve());
      host2.once('error', reject);
    });
    const resynced = await resyncedPromise;
    expect(resynced.payload.resync).toBe(true);
    expect(resynced.payload.clientLabel).toBeTruthy();
  });
});
