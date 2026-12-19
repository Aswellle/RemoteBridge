import { WSMessage, WSMessageType } from '@remotebridge/shared';

/**
 * 服务端发起的 Host 请求的统一等待注册表。
 *
 * 取代旧实现（每个代理请求往 hostWs 上挂一个临时 'message' 监听器）：
 * 监听器数量不再随并发请求增长，响应分发统一走 ws/handler 的消息循环，
 * 与 relay 正常路由解耦 —— handler 在 RESP_* 分支先调用 resolvePendingRequest，
 * 命中则该响应属于服务端（代理）请求，不再向 Client 中继。
 *
 * 生命周期：成功/错误/超时/Host 断开/会话吊销/服务关闭都必须 settle 并删除，
 * 且只 settle 一次。
 */

export const MAX_PENDING_REQUESTS = 500;

/**
 * Host 明确拒绝了请求（RESP_*_ERROR），而不是超时/断连这类基础设施故障。
 *
 * 调用方需要区分两者：拒绝的 message 是给用户看的（例如「文件内容不是有效的
 * PDF」），可以透出；超时与断连的 message 是内部细节，应换成通用文案。
 */
export class HostRejectedError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'HostRejectedError';
  }
}

interface PendingRequest {
  resolve: (payload: unknown) => void;
  reject: (err: Error) => void;
  successType: WSMessageType;
  errorTypes: WSMessageType[];
  timer: NodeJS.Timeout;
  hostId?: string;
  sessionId?: string;
}

const pending = new Map<string, PendingRequest>();

/** 统一的单次结算入口：清理计时器与 Map 后再回调 */
function settle(
  requestId: string,
  apply: (req: PendingRequest) => void,
): boolean {
  const req = pending.get(requestId);
  if (!req) return false;
  clearTimeout(req.timer);
  pending.delete(requestId);
  apply(req);
  return true;
}

/** 注册等待。必须在向 Host 发送请求【之前】调用，避免响应先于注册到达 */
export function waitForHostResponse(
  requestId: string,
  successType: WSMessageType,
  errorTypes: WSMessageType[],
  timeoutMs: number = 10000,
  context: { hostId?: string; sessionId?: string } = {},
): Promise<unknown> {
  if (pending.size >= MAX_PENDING_REQUESTS) {
    return Promise.reject(new Error('服务器繁忙，请稍后重试'));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      settle(requestId, (req) => req.reject(new Error('Host 响应超时')));
    }, timeoutMs);

    pending.set(requestId, {
      resolve,
      reject,
      successType,
      errorTypes,
      timer,
      hostId: context.hostId,
      sessionId: context.sessionId,
    });
  });
}

/**
 * 由 ws/handler 在收到 RESP_* 时调用；返回 true 表示该响应已被服务端请求消费。
 * senderHostId 为发送方 Host 连接的 hostId：请求登记时绑定了发起 Host，
 * 其他 Host 不能凭 requestId 消费不属于它的响应（单次 DoS 向量）
 */
export function resolvePendingRequest(message: WSMessage, senderHostId?: string): boolean {
  const requestId = (message.payload as { requestId?: string } | undefined)?.requestId;
  if (!requestId) return false;

  const req = pending.get(requestId);
  if (!req) return false;

  if (senderHostId && req.hostId && req.hostId !== senderHostId) {
    return false;
  }

  if (message.type === req.successType) {
    return settle(requestId, (entry) => entry.resolve(message.payload));
  }

  if (req.errorTypes.includes(message.type as WSMessageType)) {
    const payload = message.payload as { message?: string; code?: string } | undefined;
    const messageText = payload?.message || 'Host 处理失败';
    return settle(requestId, (entry) =>
      entry.reject(new HostRejectedError(messageText, payload?.code)),
    );
  }

  return false;
}

/** Host 断开时立即失败所有等待该 Host 的请求 */
export function rejectPendingRequestsForHost(hostId: string, reason = 'Host 已断开'): number {
  let count = 0;
  for (const requestId of [...pending.keys()]) {
    const req = pending.get(requestId);
    if (req?.hostId !== hostId) continue;
    if (settle(requestId, (entry) => entry.reject(new Error(reason)))) count++;
  }
  return count;
}

/** 会话吊销时立即失败该会话关联的等待请求 */
export function rejectPendingRequestsForSession(sessionId: string, reason = '会话已吊销'): number {
  let count = 0;
  for (const requestId of [...pending.keys()]) {
    const req = pending.get(requestId);
    if (req?.sessionId !== sessionId) continue;
    if (settle(requestId, (entry) => entry.reject(new Error(reason)))) count++;
  }
  return count;
}

/** 服务关闭时失败所有等待请求 */
export function rejectAllPendingRequests(reason = '服务正在关闭'): number {
  let count = 0;
  for (const requestId of [...pending.keys()]) {
    if (settle(requestId, (entry) => entry.reject(new Error(reason)))) count++;
  }
  return count;
}

/** 当前等待中的请求数（监控/测试用） */
export function pendingRequestCount(): number {
  return pending.size;
}

/** 测试辅助：清空所有等待项（不触发回调） */
export function clearPendingRequests(): void {
  for (const req of pending.values()) clearTimeout(req.timer);
  pending.clear();
}
