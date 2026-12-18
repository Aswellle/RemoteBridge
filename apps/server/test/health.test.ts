import { describe, it, expect } from 'vitest';

const BASE = process.env.RELAY_BASE || 'http://localhost:3099';

describe('health endpoints', () => {
  it('serves liveness without requiring the database', async () => {
    const res = await fetch(`${BASE}/health/live`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; instance_id?: string };
    expect(body.status).toBe('ok');
    expect(typeof body.instance_id).toBe('string');
  });

  it('serves readiness with the database probe', async () => {
    const res = await fetch(`${BASE}/health/ready`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; db?: { ok: boolean } };
    expect(body.status).toBe('ok');
    expect(body.db?.ok).toBe(true);
  });

  it('reports the cluster deployment block for single-instance mode', async () => {
    // 部署自检：未配置 RB_REDIS_URL 时必须明确写出单实例模式与数据面约束，
    // 让运维在 /health 就能看到「文件传输只走本地 socket」这个事实。
    const res = await fetch(`${BASE}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      cluster?: { enabled: boolean; mode: string; dataPlane: string; requirement: string | null };
    };
    expect(body.cluster).toBeTruthy();
    expect(body.cluster!.enabled).toBe(false);
    expect(body.cluster!.mode).toBe('single-instance');
    expect(body.cluster!.dataPlane).toBe('local-socket');
    expect(body.cluster!.requirement).toBeNull();
  });
});
