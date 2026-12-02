/**
 * P2P 下载授权句柄（Host 侧）
 *
 * RESP_DOWNLOAD_READY 不再把下载令牌交给浏览器，而是下发一次性句柄。
 * 句柄在 Host 内存中映射到「令牌 + clientId + sessionId + 过期时间」：
 * - 单次使用，消费后即失效；
 * - 只接受同一 clientId/sessionId 消费（Relay 注入的认证字段）；
 * - 过期时间跟随下载令牌（30 分钟）；
 * - 未启用 RTC 时不签发任何句柄，旧 HTTP/WS 链路行为不变。
 *
 * 句柄是 UUID，本身不携带任何文件信息；Relay 即使看到也无法换取令牌。
 */
import { randomUUID } from 'crypto';

export interface P2pDownloadAuthorization {
  token: string;
  clientId: string;
  sessionId: string;
  expiresAt: number;
}

const MAX_HANDLES = 512;

const handles = new Map<string, P2pDownloadAuthorization>();
let enabled = false;

export function setP2pDownloadAuthorizationEnabled(value: boolean): void {
  enabled = value;
  if (!value) handles.clear();
}

export function isP2pDownloadAuthorizationEnabled(): boolean {
  return enabled;
}

function sweep(now: number): void {
  for (const [handle, entry] of handles) {
    if (entry.expiresAt <= now) handles.delete(handle);
  }
}

export function createP2pDownloadAuthorization(
  input: P2pDownloadAuthorization,
): string | null {
  if (!enabled) return null;
  const now = Date.now();
  sweep(now);
  if (handles.size >= MAX_HANDLES) {
    // Map 按插入顺序迭代：淘汰最早签发的句柄，给新下载腾出空间
    const oldest = handles.keys().next().value;
    if (oldest) handles.delete(oldest);
  }
  const handle = randomUUID();
  handles.set(handle, { ...input });
  return handle;
}

/**
 * 消费句柄并返回下载令牌。身份不匹配或已过期时返回 null，且不消费句柄
 * （句柄是 UUID，猜测不可行；保留它可避免合法持有者被错误请求打断）。
 */
export function consumeP2pDownloadAuthorization(
  handle: string,
  clientId: string,
  sessionId: string,
): string | null {
  const entry = handles.get(handle);
  if (!entry) return null;
  if (entry.clientId !== clientId || entry.sessionId !== sessionId) return null;
  if (entry.expiresAt <= Date.now()) {
    handles.delete(handle);
    return null;
  }
  handles.delete(handle);
  return entry.token;
}

/** Test-only: clear handles between tests. */
export function resetP2pDownloadAuthorizationsForTests(): void {
  handles.clear();
  enabled = false;
}

/** Test-only: current handle count. */
export function p2pDownloadAuthorizationCount(): number {
  return handles.size;
}
