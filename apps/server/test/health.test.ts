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
});
