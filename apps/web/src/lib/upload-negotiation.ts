import {
  WSMessageType,
  type RespUploadPrecheckPayload,
  type RespUploadResumePayload,
  type RespUploadTargetsPayload,
  type UploadCategory,
  type UploadTargetInfo,
} from '@remotebridge/shared';

/**
 * 上传前的 Host 协商：目标目录列表与同名冲突预检。
 *
 * 两件事都是请求/响应式，响应经 Relay 按 clientId 路由回来，与请求共用
 * requestId；这里用模块级 pending 表做关联，超时则明确失败，避免弹窗
 * 永远停在"检查中"。
 */

export const UPLOAD_NEGOTIATION_TIMEOUT_MS = 5000;
/** Host 续传前可能要先重读临时文件重建摘要，给更长的等待时间 */
export const UPLOAD_RESUME_TIMEOUT_MS = 15000;

export interface UploadTargetsResult {
  targets: UploadTargetInfo[];
  error?: string;
}

export interface UploadPrecheckResult {
  exists: boolean;
  suggestedName?: string;
  error?: string;
}

interface Pending<T> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingTargets = new Map<string, Pending<UploadTargetsResult>>();
const pendingPrechecks = new Map<string, Pending<UploadPrecheckResult>>();
const pendingResumes = new Map<string, Pending<RespUploadResumePayload>>();

function settle<T>(
  map: Map<string, Pending<T>>,
  requestId: string,
  action: 'resolve' | 'reject',
  value: T | Error,
): boolean {
  const pending = map.get(requestId);
  if (!pending) return false;
  map.delete(requestId);
  clearTimeout(pending.timer);
  if (action === 'resolve') {
    pending.resolve(value as T);
  } else {
    pending.reject(value as Error);
  }
  return true;
}

function waitFor<T>(
  map: Map<string, Pending<T>>,
  requestId: string,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      map.delete(requestId);
      reject(new Error(timeoutMessage));
    }, timeoutMs);
    map.set(requestId, { resolve, reject, timer });
  });
}

function sendRequest(
  ws: WebSocket,
  type: WSMessageType,
  payload: Record<string, unknown>,
  sessionId?: string | null,
): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify({
    id: crypto.randomUUID(),
    type,
    payload,
    timestamp: Date.now(),
    sessionId: sessionId || undefined,
  }));
  return true;
}

/** 请求 Host 返回它实际配置的上传目标目录 */
export function requestUploadTargets(
  ws: WebSocket,
  sessionId?: string | null,
  timeoutMs: number = UPLOAD_NEGOTIATION_TIMEOUT_MS,
): Promise<UploadTargetsResult> {
  const requestId = crypto.randomUUID();
  const promise = waitFor(pendingTargets, requestId, timeoutMs, '获取上传位置超时');
  if (!sendRequest(ws, WSMessageType.CMD_LIST_UPLOAD_TARGETS, { requestId }, sessionId)) {
    settle(pendingTargets, requestId, 'reject', new Error('未连接到远程主机'));
  }
  return promise;
}

/** 预检单个文件在目标目录是否已有同名文件 */
export function precheckUploadFile(
  ws: WebSocket,
  params: {
    fileName: string;
    category: UploadCategory;
    targetCategory?: UploadCategory;
  },
  sessionId?: string | null,
  timeoutMs: number = UPLOAD_NEGOTIATION_TIMEOUT_MS,
): Promise<UploadPrecheckResult> {
  const requestId = crypto.randomUUID();
  const promise = waitFor(pendingPrechecks, requestId, timeoutMs, '同名文件检查超时');
  if (!sendRequest(ws, WSMessageType.CMD_UPLOAD_PRECHECK, { requestId, ...params }, sessionId)) {
    settle(pendingPrechecks, requestId, 'reject', new Error('未连接到远程主机'));
  }
  return promise;
}

/** WS 消息入口调用；返回 false 表示没有等待中的请求（可忽略的迟到响应） */
export function resolveUploadTargets(payload: RespUploadTargetsPayload): boolean {
  return settle(pendingTargets, payload.requestId, 'resolve', {
    targets: payload.targets,
    error: payload.error,
  });
}

/** WS 消息入口调用；返回 false 表示没有等待中的请求 */
export function resolveUploadPrecheck(payload: RespUploadPrecheckPayload): boolean {
  return settle(pendingPrechecks, payload.requestId, 'resolve', {
    exists: payload.exists,
    suggestedName: payload.suggestedName,
    error: payload.error,
  });
}

/** 请求 Host 返回可续传位置并恢复上传任务 */
export function requestUploadResume(
  ws: WebSocket,
  uploadId: string,
  sessionId?: string | null,
  timeoutMs: number = UPLOAD_RESUME_TIMEOUT_MS,
): Promise<RespUploadResumePayload> {
  const promise = waitFor(pendingResumes, uploadId, timeoutMs, '续传请求超时');
  if (!sendRequest(ws, WSMessageType.CMD_UPLOAD_RESUME, { uploadId }, sessionId)) {
    settle(pendingResumes, uploadId, 'reject', new Error('未连接到远程主机'));
  }
  return promise;
}

/** WS 消息入口调用；返回 false 表示没有等待中的请求 */
export function resolveUploadResume(payload: RespUploadResumePayload): boolean {
  return settle(pendingResumes, payload.uploadId, 'resolve', payload);
}

/** 仅测试使用：清空 pending 表，避免用例间串扰 */
export function resetUploadNegotiationForTests(): void {
  for (const pending of pendingTargets.values()) clearTimeout(pending.timer);
  for (const pending of pendingPrechecks.values()) clearTimeout(pending.timer);
  for (const pending of pendingResumes.values()) clearTimeout(pending.timer);
  pendingTargets.clear();
  pendingPrechecks.clear();
  pendingResumes.clear();
}
