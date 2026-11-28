import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  precheckUploadFile,
  requestUploadResume,
  requestUploadTargets,
  resetUploadNegotiationForTests,
  resolveUploadPrecheck,
  resolveUploadResume,
  resolveUploadTargets,
} from '../src/lib/upload-negotiation';
import type { RespUploadPrecheckPayload, RespUploadResumePayload, RespUploadTargetsPayload } from '@remotebridge/shared';

function fakeWs(readyState: number = WebSocket.OPEN) {
  return {
    readyState,
    send: vi.fn(),
  } as unknown as WebSocket & { send: ReturnType<typeof vi.fn> };
}

function lastSent(ws: WebSocket & { send: ReturnType<typeof vi.fn> }) {
  const raw = ws.send.mock.calls.at(-1)?.[0];
  return JSON.parse(raw as string);
}

afterEach(() => {
  resetUploadNegotiationForTests();
});

describe('requestUploadTargets', () => {
  it('sends a correlated CMD_LIST_UPLOAD_TARGETS and resolves the response', async () => {
    const ws = fakeWs();
    const promise = requestUploadTargets(ws, 's1');

    const sent = lastSent(ws);
    expect(sent.type).toBe('CMD_LIST_UPLOAD_TARGETS');
    expect(typeof sent.payload.requestId).toBe('string');
    expect(sent.sessionId).toBe('s1');

    const response = {
      requestId: sent.payload.requestId,
      targets: [{ category: 'documents', path: '/home/user/RemoteBridge-Files/documents' }],
      clientId: 'c1',
      sessionId: 's1',
    } as RespUploadTargetsPayload;
    expect(resolveUploadTargets(response)).toBe(true);

    await expect(promise).resolves.toEqual({
      targets: [{ category: 'documents', path: '/home/user/RemoteBridge-Files/documents' }],
      error: undefined,
    });
  });

  it('returns the host-reported error alongside an empty list', async () => {
    const ws = fakeWs();
    const promise = requestUploadTargets(ws);
    const sent = lastSent(ws);

    resolveUploadTargets({
      requestId: sent.payload.requestId,
      targets: [],
      error: '配置读取失败',
    } as RespUploadTargetsPayload);

    await expect(promise).resolves.toEqual({ targets: [], error: '配置读取失败' });
  });

  it('rejects when the socket is not open', async () => {
    const ws = fakeWs(WebSocket.CLOSED);
    await expect(requestUploadTargets(ws)).rejects.toThrow('未连接到远程主机');
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('rejects on timeout instead of leaving the dialog stuck', async () => {
    const ws = fakeWs();
    await expect(requestUploadTargets(ws, undefined, 10)).rejects.toThrow('获取上传位置超时');
  });

  it('ignores a response nobody is waiting for', () => {
    expect(resolveUploadTargets({
      requestId: 'unknown',
      targets: [],
    } as RespUploadTargetsPayload)).toBe(false);
  });
});

describe('precheckUploadFile', () => {
  it('sends file name, category and the chosen target', async () => {
    const ws = fakeWs();
    const promise = precheckUploadFile(ws, {
      fileName: 'report.pdf',
      category: 'documents',
      targetCategory: 'archives',
    }, 's1');

    const sent = lastSent(ws);
    expect(sent.type).toBe('CMD_UPLOAD_PRECHECK');
    expect(sent.payload).toMatchObject({
      fileName: 'report.pdf',
      category: 'documents',
      targetCategory: 'archives',
    });

    const response = {
      requestId: sent.payload.requestId,
      fileName: 'report.pdf',
      exists: true,
      suggestedName: 'report (1).pdf',
      clientId: 'c1',
      sessionId: 's1',
    } as RespUploadPrecheckPayload;
    expect(resolveUploadPrecheck(response)).toBe(true);

    await expect(promise).resolves.toEqual({
      exists: true,
      suggestedName: 'report (1).pdf',
      error: undefined,
    });
  });

  it('keeps the host-side precheck error so the dialog can warn', async () => {
    const ws = fakeWs();
    const promise = precheckUploadFile(ws, { fileName: 'a.txt', category: 'documents' });
    const sent = lastSent(ws);

    resolveUploadPrecheck({
      requestId: sent.payload.requestId,
      fileName: 'a.txt',
      exists: false,
      error: '目标目录不可访问',
    } as RespUploadPrecheckPayload);

    await expect(promise).resolves.toMatchObject({ exists: false, error: '目标目录不可访问' });
  });

  it('rejects on timeout', async () => {
    const ws = fakeWs();
    await expect(precheckUploadFile(ws, {
      fileName: 'a.txt',
      category: 'documents',
    }, undefined, 10)).rejects.toThrow('同名文件检查超时');
  });
});

describe('requestUploadResume', () => {
  it('sends a correlated CMD_UPLOAD_RESUME and resolves the Host position', async () => {
    const ws = fakeWs();
    const promise = requestUploadResume(ws, 'u1', 's1');

    const sent = lastSent(ws);
    expect(sent.type).toBe('CMD_UPLOAD_RESUME');
    expect(sent.payload.uploadId).toBe('u1');
    expect(sent.sessionId).toBe('s1');

    const response = {
      uploadId: 'u1',
      receivedBytes: 262144,
      nextSeq: 1,
      totalSize: 524288,
      clientId: 'c1',
      sessionId: 's1',
    } as RespUploadResumePayload;
    expect(resolveUploadResume(response)).toBe(true);

    await expect(promise).resolves.toEqual(response);
  });

  it('rejects when the socket is not open', async () => {
    const ws = fakeWs(WebSocket.CLOSED);
    await expect(requestUploadResume(ws, 'u1')).rejects.toThrow('未连接到远程主机');
  });

  it('ignores a late response with no pending request', () => {
    expect(resolveUploadResume({
      uploadId: 'unknown',
      receivedBytes: 0,
      nextSeq: 0,
      totalSize: 0,
    })).toBe(false);
  });
});
