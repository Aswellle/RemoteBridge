import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLUSTER_INSTANCE_ID,
  InMemoryClusterBus,
  resetClusterBusForTests,
  setClusterBusForTests,
} from '../src/cluster/cluster-bus';
import {
  HOST_OWNER_TTL_MS,
  LocalHostOwnerStore,
  RedisHostOwnerStore,
  claimHostOwner,
  closeHostOwnerStore,
  getHostOwnerStore,
  initHostOwnerStore,
  isHostLocal,
  isLocalInstance,
  lookupHostOwner,
  releaseHostOwner,
  resetLocalHostsForTests,
  setHostOwnerStoreForTests,
  type HostOwnerRecord,
  type HostOwnerStore,
} from '../src/cluster/host-owner';

/** 可控的假归属存储，用于观察读写与模拟失败。 */
class FakeStore implements HostOwnerStore {
  readonly enabled = true;
  readonly records = new Map<string, HostOwnerRecord>();
  failSet = false;
  failGet = false;
  setCalls: Array<{ hostId: string; instanceId: string; ttlMs: number }> = [];
  deleteCalls: string[] = [];

  set(hostId: string, instanceId: string, ttlMs: number): void {
    if (this.failSet) throw new Error('redis down');
    this.setCalls.push({ hostId, instanceId, ttlMs });
    this.records.set(hostId, { hostId, instanceId, updatedAt: Date.now() });
  }

  get(hostId: string): HostOwnerRecord | null {
    if (this.failGet) throw new Error('redis down');
    return this.records.get(hostId) ?? null;
  }

  delete(hostId: string): void {
    this.deleteCalls.push(hostId);
    this.records.delete(hostId);
  }

  close(): void {
    this.records.clear();
  }
}

/** 最小 Redis 客户端假实现，覆盖 RedisHostOwnerStore 用到的命令。 */
function createFakeRedisClient() {
  const store = new Map<string, { value: string; expiresAt: number | null }>();
  const errors: Array<(...args: unknown[]) => void> = [];
  return {
    store,
    errors,
    set(key: string, value: string, ...args: unknown[]) {
      // 只关心 PX 形式的过期参数
      let expiresAt: number | null = null;
      const pxIndex = args.findIndex((arg) => String(arg).toUpperCase() === 'PX');
      if (pxIndex >= 0 && typeof args[pxIndex + 1] === 'number') {
        expiresAt = Date.now() + (args[pxIndex + 1] as number);
      }
      store.set(key, { value, expiresAt });
      return 'OK';
    },
    get(key: string) {
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
        store.delete(key);
        return null;
      }
      return entry.value;
    },
    del(key: string) {
      return store.delete(key) ? 1 : 0;
    },
    disconnect() {
      // no-op
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      if (event === 'error') errors.push(listener);
      return this;
    },
  };
}

beforeEach(() => {
  resetLocalHostsForTests();
  setHostOwnerStoreForTests(new FakeStore());
});

afterEach(async () => {
  await closeHostOwnerStore();
  resetLocalHostsForTests();
  resetClusterBusForTests();
});

describe('host-owner store 选择', () => {
  it('未设置 RB_REDIS_URL 时使用本地实现且 enabled=false', () => {
    const store = initHostOwnerStore({});
    expect(store).toBeInstanceOf(LocalHostOwnerStore);
    expect(store.enabled).toBe(false);
    expect(getHostOwnerStore()).toBe(store);
  });

  it('设置 RB_REDIS_URL 时使用 Redis 实现', () => {
    const store = initHostOwnerStore({ RB_REDIS_URL: 'redis://localhost:6379' });
    expect(store).toBeInstanceOf(RedisHostOwnerStore);
    expect(store.enabled).toBe(true);
  });
});

describe('Host 归属记录', () => {
  it('claim 后本实例可命中，且写入的是当前实例 ID', async () => {
    const fake = getHostOwnerStore() as FakeStore;
    await claimHostOwner('host-1');

    expect(isHostLocal('host-1')).toBe(true);
    expect(await lookupHostOwner('host-1')).toBe(CLUSTER_INSTANCE_ID);
    expect(fake.setCalls).toHaveLength(1);
    expect(fake.setCalls[0]).toMatchObject({ hostId: 'host-1', instanceId: CLUSTER_INSTANCE_ID, ttlMs: HOST_OWNER_TTL_MS });
  });

  it('release 后归属消失，lookup 返回 null', async () => {
    const fake = getHostOwnerStore() as FakeStore;
    await claimHostOwner('host-2');
    await releaseHostOwner('host-2');

    expect(isHostLocal('host-2')).toBe(false);
    expect(await lookupHostOwner('host-2')).toBeNull();
    expect(fake.deleteCalls).toContain('host-2');
  });

  it('release 不会删除已被其他实例接管的归属（compare-and-delete）', async () => {
    const records = new Map<string, HostOwnerRecord>();
    const store: HostOwnerStore = {
      enabled: true,
      set(hostId, instanceId) {
        records.set(hostId, { hostId, instanceId, updatedAt: Date.now() });
      },
      get(hostId) {
        return records.get(hostId) ?? null;
      },
      delete(hostId) {
        records.delete(hostId);
      },
      deleteIfOwner(hostId, instanceId) {
        const current = records.get(hostId);
        if (!current || current.instanceId !== instanceId) return false;
        records.delete(hostId);
        return true;
      },
      close() {
        records.clear();
      },
    };
    setHostOwnerStoreForTests(store);
    records.set('host-other', { hostId: 'host-other', instanceId: 'other-instance', updatedAt: Date.now() });

    await releaseHostOwner('host-other');
    expect(records.has('host-other')).toBe(true);
    expect(await lookupHostOwner('host-other')).toBe('other-instance');
  });

  it('归属指向其他实例时 lookup 返回该实例 ID', async () => {
    const fake = getHostOwnerStore() as FakeStore;
    fake.records.set('host-3', { hostId: 'host-3', instanceId: 'other-instance', updatedAt: Date.now() });

    expect(await lookupHostOwner('host-3')).toBe('other-instance');
    expect(isLocalInstance('other-instance')).toBe(false);
    expect(isLocalInstance(CLUSTER_INSTANCE_ID)).toBe(true);
  });

  it('写入归属失败不抛出，降级为本地命中', async () => {
    const fake = getHostOwnerStore() as FakeStore;
    fake.failSet = true;

    await expect(claimHostOwner('host-4')).resolves.toBeUndefined();
    // 本地集合仍然记录，保证本实例内可用
    expect(isHostLocal('host-4')).toBe(true);
    expect(await lookupHostOwner('host-4')).toBe(CLUSTER_INSTANCE_ID);
  });

  it('查询归属失败返回 null，不抛出', async () => {
    const fake = getHostOwnerStore() as FakeStore;
    fake.failGet = true;

    await expect(lookupHostOwner('host-5')).resolves.toBeNull();
  });

  it('心跳续期会重复写入同一归属', async () => {
    const fake = getHostOwnerStore() as FakeStore;
    await claimHostOwner('host-6');
    await claimHostOwner('host-6');

    expect(fake.setCalls.filter((call) => call.hostId === 'host-6')).toHaveLength(2);
  });
});

describe('RedisHostOwnerStore', () => {
  it('set 写入带 TTL 的 JSON 记录，get 能读回', async () => {
    const client = createFakeRedisClient();
    const store = new RedisHostOwnerStore('redis://x', () => client);

    await store.set('host-a', 'inst-1', 5000);
    const record = await store.get('host-a');

    expect(record).toMatchObject({ hostId: 'host-a', instanceId: 'inst-1' });
    const raw = client.store.get('rb:host-owner:host-a');
    expect(raw).toBeDefined();
    expect(raw!.expiresAt).toBeGreaterThan(Date.now());
  });

  it('条目过期后 get 返回 null', async () => {
    const client = createFakeRedisClient();
    const store = new RedisHostOwnerStore('redis://x', () => client);

    await store.set('host-b', 'inst-1', 1);
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(await store.get('host-b')).toBeNull();
  });

  it('损坏的 JSON 视为无归属', async () => {
    const client = createFakeRedisClient();
    const store = new RedisHostOwnerStore('redis://x', () => client);
    client.store.set('rb:host-owner:host-c', { value: '{not json', expiresAt: null });

    expect(await store.get('host-c')).toBeNull();
  });

  it('结构不完整的记录视为无归属', async () => {
    const client = createFakeRedisClient();
    const store = new RedisHostOwnerStore('redis://x', () => client);
    client.store.set('rb:host-owner:host-d', { value: JSON.stringify({ hostId: 'host-d' }), expiresAt: null });

    expect(await store.get('host-d')).toBeNull();
  });

  it('delete 移除键', async () => {
    const client = createFakeRedisClient();
    const store = new RedisHostOwnerStore('redis://x', () => client);
    await store.set('host-e', 'inst-1', 5000);
    await store.delete('host-e');

    expect(await store.get('host-e')).toBeNull();
  });
});

describe('归属表与集群总线协作', () => {
  it('总线未启用时归属表仍按本地语义工作', async () => {
    setClusterBusForTests(new InMemoryClusterBus());
    await claimHostOwner('host-f');

    expect(await lookupHostOwner('host-f')).toBe(CLUSTER_INSTANCE_ID);
  });
});
