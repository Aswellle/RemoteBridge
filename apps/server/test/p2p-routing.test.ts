/**
 * P2P 控制消息路由：Client → Host 注入 clientId/sessionId，
 * Host → Client 的 RESP_P2P_* 按同 Host 会话回传。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { WSMessageType } from '@remotebridge/shared';
import {
  createSession,
  openWs,
  waitForMessage,
  type TestSession,
} from './helpers';

describe('P2P control message routing', () => {
  let session: TestSession;
  let hostWs: WebSocket;
  let clientWs: WebSocket;

  beforeAll(async () => {
    session = await createSession('p2p-route');
    hostWs = await openWs(session.hostToken, 'host');
    clientWs = await openWs(session.accessToken, 'client');
  });

  afterAll(() => {
    hostWs?.close();
    clientWs?.close();
  });

  it('routes CMD_P2P_TRANSFER_START to the host with trusted routing fields', async () => {
    const received = waitForMessage(
      hostWs,
      (m) => m.type === WSMessageType.CMD_P2P_TRANSFER_START,
      5000,
      'Host 未收到 P2P start',
    );
    clientWs.send(JSON.stringify({
      id: 'p2p-start-1',
      type: WSMessageType.CMD_P2P_TRANSFER_START,
      payload: {
        transferId: 't-1',
        mode: 'download',
        token: 'tok',
        clientId: 'spoofed',
      },
      timestamp: Date.now(),
      sessionId: session.sessionId,
    }));

    const msg = await received;
    expect(msg.payload).toMatchObject({
      transferId: 't-1',
      mode: 'download',
      clientId: session.clientId,
      sessionId: session.sessionId,
    });
  });

  it('routes RESP_P2P_* back to the same client', async () => {
    const received = waitForMessage(
      clientWs,
      (m) => m.type === WSMessageType.RESP_P2P_TRANSFER_ACCEPTED,
      5000,
      'Client 未收到 P2P accepted',
    );
    hostWs.send(JSON.stringify({
      id: 'p2p-accepted-1',
      type: WSMessageType.RESP_P2P_TRANSFER_ACCEPTED,
      payload: {
        transferId: 't-1',
        mode: 'download',
        clientId: session.clientId,
        sessionId: session.sessionId,
      },
      timestamp: Date.now(),
      sessionId: session.sessionId,
    }));

    const msg = await received;
    expect(msg.payload).toMatchObject({
      transferId: 't-1',
      clientId: session.clientId,
      sessionId: session.sessionId,
    });
  });

  it('routes CMD_P2P_TRANSFER_CANCEL to the host', async () => {
    const received = waitForMessage(
      hostWs,
      (m) => m.type === WSMessageType.CMD_P2P_TRANSFER_CANCEL,
      5000,
      'Host 未收到 P2P cancel',
    );
    clientWs.send(JSON.stringify({
      id: 'p2p-cancel-1',
      type: WSMessageType.CMD_P2P_TRANSFER_CANCEL,
      payload: { transferId: 't-1', reason: 'user_cancel' },
      timestamp: Date.now(),
      sessionId: session.sessionId,
    }));

    const msg = await received;
    expect(msg.payload).toMatchObject({
      transferId: 't-1',
      clientId: session.clientId,
      sessionId: session.sessionId,
    });
  });
});
