import { describe, it, expect } from 'vitest';
import WebSocket from 'ws';
import {
  API_BASE,
  createSession,
  openWs,
  wait,
  waitForClose,
} from './helpers';

/**
 * 慢消费者背压 soak（默认不在 CI 运行）。
 *
 * 每轮让 fake Host 暂停读取，客户端持续发送 256KB 二进制帧，直到 Relay
 * 按 8MB 上限关闭客户端（4009；若先触发帧队列上限则为 4008）。重复多轮后
 * 通过 /health 的 memory 字段检查 Relay RSS 没有随轮数无界增长。
 *
 * 手动运行：
 *   RB_SOAK=1 RB_SOAK_CYCLES=50 pnpm --filter @remotebridge/server test
 */

const CYCLES = Number(process.env.RB_SOAK_CYCLES || 50);
const FRAME = Buffer.alloc(256 * 1024, 7);
const ENABLED = process.env.RB_SOAK === '1';

async function relayMemory(): Promise<{ rss: number; heapUsed: number }> {
  const healthUrl = `${API_BASE.replace('/api/v1', '')}/health`;
  const res = await fetch(healthUrl);
  const body = await res.json() as { memory?: { rss: number; heapUsed: number } };
  if (!body.memory) throw new Error('/health 未返回 memory 字段');
  return body.memory;
}

describe.runIf(ENABLED)('upload backpressure soak', () => {
  it('keeps relay memory bounded across repeated slow-host overflows', async () => {
    const session = await createSession('soak');
    const before = await relayMemory();

    for (let cycle = 0; cycle < CYCLES; cycle++) {
      const host = await openWs(session.hostToken, 'host');
      // 停止读取 → 服务端发送缓冲/队列增长，触发背压上限
      const rawSocket = (host as unknown as { _socket?: { pause(): void } })._socket;
      rawSocket?.pause();

      const client = await openWs(session.accessToken, 'client');
      // 先挂 close 监听：背压可能在发送循环内就关闭客户端
      const closed = waitForClose(client, 15_000);

      for (let n = 0; n < 200 && client.readyState === WebSocket.OPEN; n++) {
        client.send(FRAME);
        if (n % 8 === 0) await wait(5);
      }

      const code = await closed;
      expect([4008, 4009]).toContain(code);

      // 强制关闭，避免暂停读取的一方拖住 close 握手
      host.terminate();
      await wait(20);
    }

    // 给 Relay 时间处理 close 事件与 GC
    await wait(1000);
    const after = await relayMemory();
    const growth = after.rss - before.rss;
    const mb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
    console.log(
      `soak: cycles=${CYCLES} rssBefore=${mb(before.rss)}MB ` +
      `rssAfter=${mb(after.rss)}MB growth=${mb(growth)}MB`,
    );

    // 每轮最多排队 8MB；允许 GC 延迟与运行时抖动，但不允许线性累积
    expect(growth).toBeLessThan(200 * 1024 * 1024);
  }, 180_000);
});
