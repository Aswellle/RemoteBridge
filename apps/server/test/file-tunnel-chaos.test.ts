import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  API_BASE,
  createSession,
  openWs,
  wait,
  waitForMessage,
  type TestSession,
} from './helpers';

/**
 * 真实 Relay + 真实 HTTP 代理下的文件隧道故障注入（TASK-0204）。
 * 覆盖 Host 中途断开、Host 读错误、客户端主动断开和连续故障后的恢复。
 */

const FILE_SIZE = 2 * 1024 * 1024;
const CHUNK = 256 * 1024;
const TOKEN = 'chaos-token';

const auth = () => ({ Authorization: `Bearer ${session.accessToken}` });
const downloadUrl = () =>
  `${API_BASE}/proxy/download/${session.sessionId}?filePath=${encodeURIComponent('/chaos/big.bin')}`;

function chunkMessage(transferId: string, seq: number, eof: boolean, size = CHUNK): string {
  return JSON.stringify({
    id: `chunk-${transferId}-${seq}`,
    type: 'RESP_FILE_CHUNK',
    payload: {
      transferId,
      seq,
      eof,
      data: Buffer.alloc(size, 1).toString('base64'),
      totalSize: FILE_SIZE,
      rangeStart: 0,
      rangeEnd: FILE_SIZE - 1,
      contentType: 'application/octet-stream',
      fileName: 'chaos.bin',
    },
    timestamp: Date.now(),
  });
}

function readyMessage(payload: any): string {
  return JSON.stringify({
    id: `ready-${payload.requestId}`,
    type: 'RESP_DOWNLOAD_READY',
    payload: {
      requestId: payload.requestId,
      downloadUrl: `http://127.0.0.1:9/download?token=${TOKEN}`,
      fileName: 'chaos.bin',
      fileSize: FILE_SIZE,
      expiresAt: Date.now() + 60_000,
      clientId: payload.clientId,
      sessionId: payload.sessionId,
    },
    timestamp: Date.now(),
    sessionId: payload.sessionId,
  });
}

let session: TestSession;
const hosts: WebSocket[] = [];

async function openHost(
  onFetch: (host: WebSocket, payload: any) => void,
): Promise<WebSocket> {
  const host = await openWs(session.hostToken, 'host');
  hosts.push(host);
  // 等 Relay 完成 host 连接注册，避免代理先于注册拿到旧/空 socket
  await wait(50);
  host.on('message', (data) => {
    let message: any;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (message.type === 'CMD_REQUEST_DOWNLOAD') {
      host.send(readyMessage(message.payload));
    } else if (message.type === 'CMD_FETCH_FILE') {
      onFetch(host, message.payload);
    }
  });
  return host;
}

async function downloadFailsPromptly(timeoutMs = 5000): Promise<number> {
  const started = Date.now();
  let failed = false;
  try {
    const res = await fetch(downloadUrl(), { headers: auth() });
    if (res.status >= 400) {
      failed = true;
      await res.arrayBuffer().catch(() => {});
    } else {
      // 响应头已发出后 Host 断开：读取 body 必须失败，而不是挂到 30s 空闲超时
      try {
        await res.arrayBuffer();
      } catch {
        failed = true;
      }
    }
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
  const elapsed = Date.now() - started;
  expect(elapsed).toBeLessThan(timeoutMs);
  return elapsed;
}

beforeAll(async () => {
  session = await createSession('chaos');
});

afterAll(() => {
  for (const host of hosts) {
    try {
      host.close();
    } catch {}
  }
});

describe('file tunnel chaos', () => {
  it('fails an in-flight download when the host disconnects mid-stream', async () => {
    await openHost((host, payload) => {
      host.send(chunkMessage(payload.transferId, 0, false));
      setTimeout(() => host.close(), 50);
    });

    await downloadFailsPromptly();
  }, 15_000);

  it('maps a host read error to 502 TUNNEL_ERROR', async () => {
    await openHost((host, payload) => {
      host.send(JSON.stringify({
        id: `err-${payload.transferId}`,
        type: 'RESP_FILE_ERROR',
        payload: {
          transferId: payload.transferId,
          code: 'FS_ERROR',
          message: '模拟读取失败',
        },
        timestamp: Date.now(),
      }));
    });

    const res = await fetch(downloadUrl(), { headers: auth() });
    expect(res.status).toBe(502);
    const body = await res.json() as any;
    expect(body.error?.code).toBe('TUNNEL_ERROR');
  }, 15_000);

  it('notifies the host when the client aborts a download', async () => {
    const host = await openHost((hostWs, payload) => {
      hostWs.send(chunkMessage(payload.transferId, 0, false));
    });

    const fetchCmd = waitForMessage(host, (m) => m.type === 'CMD_FETCH_FILE', 5000);
    const controller = new AbortController();
    const response = fetch(downloadUrl(), {
      headers: auth(),
      signal: controller.signal,
    }).catch(() => undefined);

    const cmd = await fetchCmd;
    const cancelled = waitForMessage(
      host,
      (m) => m.type === 'CMD_CANCEL_TRANSFER' && m.payload?.transferId === cmd.payload.transferId,
      3000,
    );

    controller.abort();
    await cancelled;
    await response;
  }, 15_000);

  it('keeps serving downloads after repeated host disconnects', async () => {
    for (let i = 0; i < 3; i++) {
      await openHost((host, payload) => {
        host.send(chunkMessage(payload.transferId, 0, false));
        setTimeout(() => host.close(), 20);
      });
      await downloadFailsPromptly();
    }

    // 最后一次使用健康 Host，确认中途断开没有把隧道/注册表卡死
    await openHost((host, payload) => {
      for (let seq = 0; seq < FILE_SIZE / CHUNK; seq++) {
        host.send(chunkMessage(payload.transferId, seq, seq === FILE_SIZE / CHUNK - 1));
      }
    });

    const res = await fetch(downloadUrl(), { headers: auth() });
    expect(res.status).toBe(200);
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.length).toBe(FILE_SIZE);
    expect(body.every((byte) => byte === 1)).toBe(true);
  }, 20_000);
});
