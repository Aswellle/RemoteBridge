/**
 * 消息 outbox — WS 路径联调测试
 *
 * 覆盖 REST 路径（message-outbox.test.ts）没有触及的 WS 语义：
 *  - Client 发送 MSG_TEXT：先落库，再回 MSG_ACCEPTED（带 seq），Host 收到的 MSG_TEXT 带同一 seq
 *  - Host 发送 MSG_TEXT：同样分配 seq，Client 收到带 seq 的消息
 *  - 接收端 MSG_DELIVERED → 发送端收到 MSG_DELIVERY_RECEIPT（两个方向）
 *  - 同一 idempotencyKey 重发：复用同一 seq，不产生重复行
 *  - 历史接口 sinceSeq 游标：增量结果按 seq 升序
 *
 * 前置条件: 服务器已运行（默认 localhost:3099，由 globalSetup 自动拉起）
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import {
  API_BASE,
  openWs,
  createSession,
  wait,
  waitForMessage,
  type TestSession,
} from './helpers';

describe('消息 outbox — WS 路径', () => {
  let session: TestSession;
  let hostWs: WebSocket;
  let clientWs: WebSocket;

  beforeAll(async () => {
    session = await createSession('outbox-ws');
    hostWs = await openWs(session.hostToken, 'host');
    clientWs = await openWs(session.accessToken, 'client');
    await wait(300);
  });

  afterAll(() => {
    hostWs?.close();
    clientWs?.close();
  });

  it('Client→Host：先落库再投递，发送端收到 MSG_ACCEPTED(seq)，Host 收到的 MSG_TEXT 带同一 seq', async () => {
    const messageId = 'outbox-ws-c2h-' + Date.now();

    const acceptedPromise = waitForMessage(
      clientWs,
      (m) => m.type === 'MSG_ACCEPTED' && m.payload?.messageId === messageId,
      5000,
      '未收到 MSG_ACCEPTED',
    );
    const hostTextPromise = waitForMessage(
      hostWs,
      (m) => m.type === 'MSG_TEXT' && m.payload?.messageId === messageId,
      5000,
      'Host 未收到 MSG_TEXT',
    );

    clientWs.send(
      JSON.stringify({
        id: messageId,
        type: 'MSG_TEXT',
        payload: { content: '来自客户端的 outbox 消息', idempotencyKey: messageId, clientTimestamp: Date.now() },
        timestamp: Date.now(),
        sessionId: session.sessionId,
      }),
    );

    const accepted = await acceptedPromise;
    expect(accepted.payload.messageId).toBe(messageId);
    expect(typeof accepted.payload.seq).toBe('number');
    expect(accepted.payload.seq).toBeGreaterThan(0);

    const hostText = await hostTextPromise;
    expect(hostText.payload.seq).toBe(accepted.payload.seq);
    expect(hostText.payload.clientId).toBe(session.clientId);
    expect(hostText.payload.content).toBe('来自客户端的 outbox 消息');
  });

  it('Host→Client：Host 收到 MSG_ACCEPTED(seq)，Client 收到的 MSG_TEXT 带同一 seq', async () => {
    const messageId = 'outbox-ws-h2c-' + Date.now();

    const hostAcceptedPromise = waitForMessage(
      hostWs,
      (m) => m.type === 'MSG_ACCEPTED' && m.payload?.messageId === messageId,
      5000,
      'Host 未收到 MSG_ACCEPTED',
    );
    const clientTextPromise = waitForMessage(
      clientWs,
      (m) => m.type === 'MSG_TEXT' && m.payload?.messageId === messageId,
      5000,
      'Client 未收到 MSG_TEXT',
    );

    hostWs.send(
      JSON.stringify({
        id: messageId,
        type: 'MSG_TEXT',
        payload: { content: '来自主机的 outbox 消息', clientId: session.clientId },
        timestamp: Date.now(),
      }),
    );

    const hostAccepted = await hostAcceptedPromise;
    const clientText = await clientTextPromise;
    expect(clientText.payload.seq).toBe(hostAccepted.payload.seq);
    expect(clientText.payload.senderType).toBe('host');
  });

  it('Host 确认送达 → Client 收到 MSG_DELIVERY_RECEIPT', async () => {
    const messageId = 'outbox-ws-receipt-c-' + Date.now();
    const acceptedPromise = waitForMessage(
      clientWs,
      (m) => m.type === 'MSG_ACCEPTED' && m.payload?.messageId === messageId,
    );
    clientWs.send(
      JSON.stringify({
        id: messageId,
        type: 'MSG_TEXT',
        payload: { content: '等待送达确认', idempotencyKey: messageId },
        timestamp: Date.now(),
        sessionId: session.sessionId,
      }),
    );
    await acceptedPromise;

    const receiptPromise = waitForMessage(
      clientWs,
      (m) => m.type === 'MSG_DELIVERY_RECEIPT' && m.payload?.messageId === messageId,
      5000,
      '未收到 MSG_DELIVERY_RECEIPT',
    );
    hostWs.send(
      JSON.stringify({
        id: 'ack-' + Date.now(),
        type: 'MSG_DELIVERED',
        payload: {
          messageId,
          deliveredAt: Date.now(),
          clientId: session.clientId,
          sessionId: session.sessionId,
        },
        timestamp: Date.now(),
      }),
    );
    const receipt = await receiptPromise;
    expect(receipt.payload.messageId).toBe(messageId);
  });

  it('Client 确认送达 → Host 收到 MSG_DELIVERY_RECEIPT', async () => {
    const messageId = 'outbox-ws-receipt-h-' + Date.now();
    const hostAcceptedPromise = waitForMessage(
      hostWs,
      (m) => m.type === 'MSG_ACCEPTED' && m.payload?.messageId === messageId,
    );
    const clientTextPromise = waitForMessage(
      clientWs,
      (m) => m.type === 'MSG_TEXT' && m.payload?.messageId === messageId,
    );
    hostWs.send(
      JSON.stringify({
        id: messageId,
        type: 'MSG_TEXT',
        payload: { content: '主机消息等待客户端确认', clientId: session.clientId },
        timestamp: Date.now(),
      }),
    );
    await hostAcceptedPromise;
    await clientTextPromise;

    const receiptPromise = waitForMessage(
      hostWs,
      (m) => m.type === 'MSG_DELIVERY_RECEIPT' && m.payload?.messageId === messageId,
      5000,
      'Host 未收到 MSG_DELIVERY_RECEIPT',
    );
    clientWs.send(
      JSON.stringify({
        id: 'ack-' + Date.now(),
        type: 'MSG_DELIVERED',
        payload: { messageId, deliveredAt: Date.now(), sessionId: session.sessionId },
        timestamp: Date.now(),
      }),
    );
    const receipt = await receiptPromise;
    expect(receipt.payload.messageId).toBe(messageId);
  });

  it('同 idempotencyKey 重发：复用同一 seq，历史只有一行', async () => {
    const key = 'outbox-ws-idem-' + Date.now();
    const firstPromise = waitForMessage(
      clientWs,
      (m) => m.type === 'MSG_ACCEPTED' && m.payload?.messageId === key,
    );
    clientWs.send(
      JSON.stringify({
        id: key,
        type: 'MSG_TEXT',
        payload: { content: '重发幂等', idempotencyKey: key },
        timestamp: Date.now(),
        sessionId: session.sessionId,
      }),
    );
    const first = await firstPromise;

    const secondPromise = waitForMessage(
      clientWs,
      (m) => m.type === 'MSG_ACCEPTED' && m.payload?.messageId === key,
    );
    // 不同顶层 id，相同幂等键：命中已有行，返回原 id 与 seq
    clientWs.send(
      JSON.stringify({
        id: 'resend-' + Date.now(),
        type: 'MSG_TEXT',
        payload: { content: '重发幂等', idempotencyKey: key },
        timestamp: Date.now(),
        sessionId: session.sessionId,
      }),
    );
    const second = await secondPromise;
    expect(second.payload.seq).toBe(first.payload.seq);
    expect(second.payload.messageId).toBe(key);

    const hist = await fetch(`${API_BASE}/messages/${session.sessionId}?limit=200`, {
      headers: { Authorization: `Bearer ${session.accessToken}` },
    }).then((r) => r.json());
    const rows = (hist.data || []).filter((m: any) => m.content === '重发幂等');
    expect(rows).toHaveLength(1);
  });

  it('sinceSeq 游标：只返回游标之后的消息且按 seq 升序', async () => {
    const anchor = await fetch(`${API_BASE}/messages/${session.sessionId}?limit=1`, {
      headers: { Authorization: `Bearer ${session.accessToken}` },
    }).then((r) => r.json());
    const anchorSeq = anchor.data?.[0]?.seq ?? 0;

    const messageId = 'outbox-ws-cursor-' + Date.now();
    const acceptedPromise = waitForMessage(
      clientWs,
      (m) => m.type === 'MSG_ACCEPTED' && m.payload?.messageId === messageId,
    );
    clientWs.send(
      JSON.stringify({
        id: messageId,
        type: 'MSG_TEXT',
        payload: { content: '游标增量', idempotencyKey: messageId },
        timestamp: Date.now(),
        sessionId: session.sessionId,
      }),
    );
    const accepted = await acceptedPromise;
    expect(accepted.payload.seq).toBeGreaterThan(anchorSeq);

    const res = await fetch(
      `${API_BASE}/messages/${session.sessionId}?sinceSeq=${anchorSeq}&limit=200`,
      { headers: { Authorization: `Bearer ${session.accessToken}` } },
    ).then((r) => r.json());
    const seqs = (res.data as Array<{ seq?: number }>).map((m) => m.seq ?? 0);
    expect(seqs.every((s) => s > anchorSeq)).toBe(true);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect((res.data as Array<{ id: string }>).some((m) => m.id === messageId)).toBe(true);
  });
});
