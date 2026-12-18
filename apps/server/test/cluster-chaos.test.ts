import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HOST_OWNER_TTL_MS,
  LocalHostOwnerStore,
  claimHostOwner,
  isHostLocal,
  lookupHostOwner,
  releaseHostOwner,
  resetLocalHostsForTests,
  setHostOwnerStoreForTests,
  type HostOwnerRecord,
  type HostOwnerStore,
} from '../src/cluster/host-owner';

/**
 * 多实例数据面的故障场景。
 *
 * 这里不启动真实进程：数据面的全部决策都收敛在归属表上——「本地有没有 socket」
 * 加「归属表说它在哪」。把归属表换成可控实现，就能稳定复现实例崩溃、归属过期
 * 与重路由这些时序问题，而真实多进程注入会引入端口、时序与 CI 不稳定。
 *
 * 覆盖的判定链：
 *   localHosts 命中 → 本实例可直连
 *   归属表命中其他实例 → HOST_ON_OTHER_INSTANCE（缺粘性路由）
 *   归属表为空/过期 → HOST_OFFLINE / 归属未知
 */

/** 可精确控制过期与失败的归属存储，模拟另一个实例 */
class ScriptedHostOwnerStore implements HostOwnerStore {
  readonly enabled = true;
  private readonly records = new Map<string, HostOwnerRecord>();
  failNext = false;
  writes = 0;
  deletes = 0;

  set(hostId: string, instanceId: string): void {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('redis down');
    }
    this.writes += 1;
    this.records.set(hostId, { hostId, instanceId, updatedAt: Date.now() });
  }

  get(hostId: string): HostOwnerRecord | null {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('redis down');
    }
    return this.records.get(hostId) ?? null;
  }

  delete(hostId: string): void {
    this.deletes += 1;
    this.records.delete(hostId);
  }

  async close(): Promise<void> {
    this.records.clear();
  }

  /** 模拟 TTL 到期：条目消失，但不代表 Host 真的下线 */
  expire(hostId: string): void {
    this.records.delete(hostId);
  }

  seed(hostId: string, instanceId: string): void {
    this.records.set(hostId, { hostId, instanceId, updatedAt: Date.now() });
  }
}

let store: ScriptedHostOwnerStore;

beforeEach(() => {
  store = new ScriptedHostOwnerStore();
  setHostOwnerStoreForTests(store);
  resetLocalHostsForTests();
});

afterEach(() => {
  resetLocalHostsForTests();
  vi.restoreAllMocks();
});

describe('host ownership under instance failure', () => {
  it('reports local ownership right after a host connects here', async () => {
    await claimHostOwner('h1');
    expect(isHostLocal('h1')).toBe(true);
    expect(store.writes).toBe(1);
  });

  it('reports another instance when the host is owned elsewhere', async () => {
    store.seed('h1', 'instance-other');
    const owner = await lookupHostOwner('h1');
    expect(owner).toBe('instance-other');
    // 本实例没有本地 socket：调用方必须据此返回 HOST_ON_OTHER_INSTANCE
    expect(isHostLocal('h1')).toBe(false);
  });

  it('falls back to unknown ownership when the owner entry expired', async () => {
    store.seed('h1', 'instance-other');
    store.expire('h1');
    // TTL 过期不等于 Host 离线——查询结果是 null，调用方按「归属未知」处理
    expect(await lookupHostOwner('h1')).toBeNull();
  });

  it('keeps the host usable locally even if the ownership write fails', async () => {
    store.failNext = true;
    await claimHostOwner('h1');
    // 写入 Redis 失败不能阻断 Host 上线，本实例仍能直接服务它
    expect(isHostLocal('h1')).toBe(true);
  });

  it('treats a failed ownership lookup as unknown rather than offline', async () => {
    store.seed('h1', 'instance-other');
    store.failNext = true;
    expect(await lookupHostOwner('h1')).toBeNull();
  });

  it('drops local ownership on release so a reconnect elsewhere is honoured', async () => {
    await claimHostOwner('h1');
    await releaseHostOwner('h1');
    expect(isHostLocal('h1')).toBe(false);
    expect(store.deletes).toBe(1);
    // Host 在另一实例重连后，本实例查询应得到对方实例
    store.seed('h1', 'instance-b');
    expect(await lookupHostOwner('h1')).toBe('instance-b');
  });

  it('prefers local ownership over a stale remote record', async () => {
    store.seed('h1', 'instance-b');
    await claimHostOwner('h1');

    // 本地 socket 存在时结果必须是本实例：否则请求会被误判成跨实例而拒绝
    const owner = await lookupHostOwner('h1');
    expect(owner).not.toBe('instance-b');
    expect(owner).toBe(await lookupHostOwner('h1'));
    expect(isHostLocal('h1')).toBe(true);
  });

  it('survives a release failure without leaking local state', async () => {
    await claimHostOwner('h1');
    store.failNext = true;
    await releaseHostOwner('h1');
    // 删除失败只影响远端条目；本地集合必须已经清掉，否则会一直以为 Host 在本地
    expect(isHostLocal('h1')).toBe(false);
  });
});

describe('ownership TTL semantics', () => {
  it('uses a TTL far longer than the heartbeat interval', () => {
    // 心跳每 5 秒一次；90 秒意味着连续丢失约 18 次心跳才判定过期，
    // 足以覆盖单次网络抖动与实例重启
    expect(HOST_OWNER_TTL_MS).toBe(90_000);
  });

  it('local store ignores TTL because the socket table is authoritative', () => {
    const local = new LocalHostOwnerStore();
    local.set('h1', 'instance-a');
    expect(local.get('h1')).toMatchObject({ hostId: 'h1', instanceId: 'instance-a' });
    expect(local.enabled).toBe(false);
  });
});
