/**
 * WebSocket 连接配额。
 *
 * 认证只能阻止无凭据连接，不能阻止已认证客户端反复建连占用文件描述符与内存。
 * 这里按 IP、全局总量和单 Host 客户端数三个维度计数；租约在 socket close 时释放。
 */

export interface ConnectionLimitConfig {
  maxPerIp: number;
  maxTotal: number;
  maxClientsPerHost: number;
}

export interface ConnectionLease {
  release: () => void;
}

function positiveEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export const CONNECTION_LIMITS: ConnectionLimitConfig = {
  maxPerIp: positiveEnv('RB_MAX_CONNECTIONS_PER_IP', 50),
  maxTotal: positiveEnv('RB_MAX_CONNECTIONS', 2000),
  maxClientsPerHost: positiveEnv('RB_MAX_CLIENTS_PER_HOST', 64),
};

function makeLease(onRelease: () => void): ConnectionLease {
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      onRelease();
    },
  };
}

export class ConnectionLimiter {
  private readonly byIp = new Map<string, number>();
  private readonly clientsByHost = new Map<string, number>();
  private total = 0;
  private readonly config: ConnectionLimitConfig;

  constructor(config: Partial<ConnectionLimitConfig> = {}) {
    this.config = { ...CONNECTION_LIMITS, ...config };
  }

  /** 获取一个连接名额；达到全局或单 IP 上限时返回 null。 */
  acquire(ip: string): ConnectionLease | null {
    const currentIp = this.byIp.get(ip) ?? 0;
    if (this.total >= this.config.maxTotal || currentIp >= this.config.maxPerIp) {
      return null;
    }

    this.total += 1;
    this.byIp.set(ip, currentIp + 1);

    return makeLease(() => {
      this.total = Math.max(0, this.total - 1);
      const remaining = (this.byIp.get(ip) ?? 1) - 1;
      if (remaining <= 0) this.byIp.delete(ip);
      else this.byIp.set(ip, remaining);
    });
  }

  /** 为某个 Host 的客户端连接获取名额；达到该 Host 上限时返回 null。 */
  acquireHostSlot(hostId: string): ConnectionLease | null {
    const current = this.clientsByHost.get(hostId) ?? 0;
    if (current >= this.config.maxClientsPerHost) return null;

    this.clientsByHost.set(hostId, current + 1);
    return makeLease(() => {
      const remaining = (this.clientsByHost.get(hostId) ?? 1) - 1;
      if (remaining <= 0) this.clientsByHost.delete(hostId);
      else this.clientsByHost.set(hostId, remaining);
    });
  }

  get totalCount(): number {
    return this.total;
  }

  get ipCount(): number {
    return this.byIp.size;
  }

  clientCountForHost(hostId: string): number {
    return this.clientsByHost.get(hostId) ?? 0;
  }
}

export const connectionLimiter = new ConnectionLimiter();
