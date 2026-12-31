/**
 * 会话内多场景验证 (P1-14)，移植自:
 *  - manual-file-tunnel.mjs        — WS 文件隧道全链路（下载/Range/预览/错误）
 *  - manual-message-history.mjs    — 消息持久化双向语义 + 去重
 *  - manual-rest-fallback-routing.mjs — REST 消息回退的路由字段注入
 *  - manual-host-reconnect.mjs      — Host 断线重连后的路由映射重建
 *
 * 4 个脚本共用同一个会话/WS 连接（register-host 受 5/分钟/IP 限流，
 * 与 relay-roundtrip.test.ts 各占一次配额）。"Host 断线重连" 放在最后，
 * 因为它会关闭并重建 hostWs 连接，其它场景依赖最初建立的 hostWs/clientWs。
 *
 * 前置条件: 服务器已运行（默认 localhost:3099，由 vitest globalSetup 自动拉起）
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import { encodeFileChunkFrame } from '@remotebridge/shared';
import { API_BASE, openWs, post, postWithCookies, createSession, wait, type TestSession } from './helpers';

/** 发起一次 CMD_REQUEST_DOWNLOAD，等 Host 回 RESP_DOWNLOAD_READY（含 opaque resourceId） */
function requestDownload(
  ws: WebSocket,
  requestId: string,
  sessionId: string,
  filePath = '/data/test.bin',
): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('等待 RESP_DOWNLOAD_READY 超时'));
    }, 5000);
    const onMessage = (data: unknown) => {
      const msg = JSON.parse(String(data));
      if (msg.type === 'RESP_DOWNLOAD_READY' && msg.payload?.requestId === requestId) {
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve(msg.payload);
      }
    };
    ws.on('message', onMessage);
    ws.send(JSON.stringify({
      id: requestId,
      type: 'CMD_REQUEST_DOWNLOAD',
      payload: { requestId, filePath },
      timestamp: Date.now(),
      sessionId,
    }));
  });
}

function buildTestFile(size: number): Buffer {
  const file = Buffer.alloc(size);
  for (let i = 0; i < size; i++) file[i] = (i * 7 + (i >> 8)) & 0xff;
  return file;
}

describe('会话内多场景验证 (P1-14)', () => {
  let session: TestSession;
  let hostWs: WebSocket;
  let clientWs: WebSocket;

  beforeAll(async () => {
    session = await createSession('flow');
    hostWs = await openWs(session.hostToken, 'host');
    clientWs = await openWs(session.accessToken, 'client');
    await wait(300);
  });

  afterAll(() => {
    hostWs?.close();
    clientWs?.close();
  });

  describe('WS 文件隧道 (移植自 manual-file-tunnel.mjs)', () => {
    const FILE_SIZE = 700 * 1000;
    const CHUNK = 256 * 1024;
    const FILE = buildTestFile(FILE_SIZE);
    let tokenSeq = 0;
    const issuedTokens = new Map<string, string>();
    // 模拟代理兑换阶段 Host 一次性失败：失败路径不应消耗单次资源授权
    let failNextProxyDownload = false;

    beforeAll(() => {
      // 模拟桌面端 Host：签发单次令牌 + 响应 CMD_FETCH_FILE 分块
      hostWs.on('message', (data) => {
        const msg = JSON.parse(data.toString());

        if (msg.type === 'CMD_REQUEST_DOWNLOAD' || msg.type === 'CMD_REQUEST_PREVIEW') {
          const { requestId, filePath } = msg.payload;
          if (msg.type === 'CMD_REQUEST_DOWNLOAD' && failNextProxyDownload) {
            failNextProxyDownload = false;
            hostWs.send(
              JSON.stringify({
                id: 'err-' + requestId,
                type: 'RESP_DOWNLOAD_ERROR',
                payload: { requestId, code: 'FILE_NOT_FOUND', message: '模拟临时失败' },
                timestamp: Date.now(),
              }),
            );
            return;
          }
          const token = `tk-${++tokenSeq}`;
          issuedTokens.set(token, filePath);
          const isPreview = msg.type === 'CMD_REQUEST_PREVIEW';
          hostWs.send(
            JSON.stringify({
              id: 'resp-' + requestId,
              type: isPreview ? 'RESP_PREVIEW_READY' : 'RESP_DOWNLOAD_READY',
              payload: {
                requestId,
                // 端口 9 (discard) 不可达：若 Relay 仍尝试 HTTP 直连必然失败
                [isPreview ? 'previewUrl' : 'downloadUrl']: `http://127.0.0.1:9/${isPreview ? 'preview' : 'download'}?token=${token}`,
                fileName: 'test.bin',
                fileSize: FILE_SIZE,
                extension: 'bin',
                category: 'text',
                // 续传校验器：客户端用 If-Range 回传，代理据此判断文件是否已变化
                etag: '"v1"',
                lastModified: 'Wed, 01 Jan 2025 00:00:00 GMT',
                expiresAt: Date.now() + 60000,
              },
              timestamp: Date.now(),
            }),
          );
          return;
        }

        if (msg.type === 'CMD_FETCH_FILE') {
          const { transferId, token, rangeStart, rangeEnd } = msg.payload;
          const filePath = issuedTokens.get(token);
          if (!filePath) return;
          issuedTokens.delete(token); // 单次使用

          if (filePath === '/err') {
            hostWs.send(
              JSON.stringify({
                id: 'err-' + transferId,
                type: 'RESP_FILE_ERROR',
                payload: { transferId, code: 'FS_ERROR', message: '模拟读取失败' },
                timestamp: Date.now(),
              }),
            );
            return;
          }

          const start = rangeStart ?? 0;
          const end = rangeEnd ?? FILE_SIZE - 1;
          const slice = FILE.subarray(start, end + 1);

          // P1-12: 二进制帧路径 —— 用 /data/test-binary.bin 触发，
          // 模拟桌面端 file-tunnel.ts 改用 sendRaw(encodeFileChunkFrame(...)) 发送非空分块
          if (filePath === '/data/test-binary.bin') {
            let seq = 0;
            for (let off = 0; off < slice.length; off += CHUNK) {
              const part = slice.subarray(off, Math.min(off + CHUNK, slice.length));
              const currentSeq = seq++;
              const eof = off + CHUNK >= slice.length;
              const meta = currentSeq === 0
                ? { totalSize: FILE_SIZE, rangeStart: start, rangeEnd: end, contentType: 'application/x-test-binary', fileName: 'test-binary.bin' }
                : {};
              hostWs.send(encodeFileChunkFrame({ transferId, seq: currentSeq, eof, ...meta }, Buffer.from(part)));
            }
            return;
          }

          let seq = 0;
          for (let off = 0; off < slice.length; off += CHUNK) {
            const part = slice.subarray(off, Math.min(off + CHUNK, slice.length));
            hostWs.send(
              JSON.stringify({
                id: `chunk-${transferId}-${seq}`,
                type: 'RESP_FILE_CHUNK',
                payload: {
                  transferId,
                  seq: seq++,
                  data: part.toString('base64'),
                  eof: off + CHUNK >= slice.length,
                  totalSize: FILE_SIZE,
                  rangeStart: start,
                  rangeEnd: end,
                  contentType: 'application/x-test',
                  fileName: 'test.bin',
                },
                timestamp: Date.now(),
              }),
            );
          }
        }
      });
    });

    it('完整下载：200 + Content-Length + 内容一致 + Content-Disposition: attachment', async () => {
      const res = await fetch(
        `${API_BASE}/proxy/download/${session.sessionId}?filePath=${encodeURIComponent('/data/test.bin')}`,
        { headers: { Authorization: `Bearer ${session.accessToken}` } },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('content-length')).toBe(String(FILE_SIZE));
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.equals(FILE)).toBe(true);
      expect(res.headers.get('content-disposition') || '').toContain('attachment');
    });

    it('rb_access cookie 鉴权同样可用，无需 Authorization 头（02a-S11 后 Web 端的实际调用方式）', async () => {
      const res = await fetch(
        `${API_BASE}/proxy/download/${session.sessionId}?filePath=${encodeURIComponent('/data/test.bin')}`,
        { headers: { Cookie: `rb_access=${session.accessToken}` } },
      );
      expect(res.status).toBe(200);
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.equals(FILE)).toBe(true);
    });

    it('Range 下载：206 + Content-Range + 字节切片一致', async () => {
      const res = await fetch(
        `${API_BASE}/proxy/download/${session.sessionId}?filePath=${encodeURIComponent('/data/test.bin')}`,
        {
          headers: {
            Authorization: `Bearer ${session.accessToken}`,
            Range: 'bytes=1000-99999',
          },
        },
      );
      expect(res.status).toBe(206);
      expect(res.headers.get('content-range')).toBe(`bytes 1000-99999/${FILE_SIZE}`);
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.length).toBe(99000);
      expect(body.equals(FILE.subarray(1000, 100000))).toBe(true);
    });

    it('预览：200 + Host 报告的 Content-Type 透传', async () => {
      const res = await fetch(
        `${API_BASE}/proxy/preview/${session.sessionId}?filePath=${encodeURIComponent('/data/test.bin')}`,
        { headers: { Authorization: `Bearer ${session.accessToken}` } },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/x-test');
      // 预览内容按扩展名声明类型，不允许浏览器再自行嗅探：一个扩展名是
      // .pdf、内容却是 HTML 的文件被直接打开时不能变成可执行的页面
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.equals(FILE)).toBe(true);
    });

    it('预览 Range：206 + Content-Range + 字节切片一致（流式预览探测依赖）', async () => {
      // 视频/PDF 预览先发一个小范围探测（Range: bytes=0-1023，同时取回文件
      // 头部用于内容确认），代理必须回 206 才能判定支持区间流式；返回 200
      // 会退回整份下载。这里用 1 字节，验证的是区间语义而不是探测尺寸。
      const res = await fetch(
        `${API_BASE}/proxy/preview/${session.sessionId}?filePath=${encodeURIComponent('/data/test.bin')}`,
        {
          headers: {
            Authorization: `Bearer ${session.accessToken}`,
            Range: 'bytes=0-0',
          },
        },
      );
      expect(res.status).toBe(206);
      expect(res.headers.get('content-range')).toBe(`bytes 0-0/${FILE_SIZE}`);
      expect(res.headers.get('accept-ranges')).toBe('bytes');
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.length).toBe(1);
      expect(body[0]).toBe(FILE[0]);
    });

    it('Host 读取失败 → 502 TUNNEL_ERROR', async () => {
      const res = await fetch(
        `${API_BASE}/proxy/download/${session.sessionId}?filePath=${encodeURIComponent('/err')}`,
        { headers: { Authorization: `Bearer ${session.accessToken}` } },
      );
      expect(res.status).toBe(502);
      const json = await res.json();
      expect(json.error?.code).toBe('TUNNEL_ERROR');
    });

    it('opaque resourceId：下载成功，且同一句柄不能重复消费', async () => {
      const requestId = `res-${Date.now()}`;
      const readyPromise = new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('等待 RESP_DOWNLOAD_READY 超时')), 5000);
        const onMessage = (data: unknown) => {
          const msg = JSON.parse(String(data));
          if (msg.type === 'RESP_DOWNLOAD_READY' && msg.payload?.requestId === requestId) {
            clearTimeout(timer);
            clientWs.off('message', onMessage);
            resolve(msg.payload);
          }
        };
        clientWs.on('message', onMessage);
      });

      clientWs.send(JSON.stringify({
        id: requestId,
        type: 'CMD_REQUEST_DOWNLOAD',
        payload: { requestId, filePath: '/data/test.bin' },
        timestamp: Date.now(),
        sessionId: session.sessionId,
      }));

      const ready = await readyPromise;
      expect(ready.resourceId).toBeTruthy();
      // Host 本机令牌 URL 必须在转发给 Client 前被剥离，浏览器只拿 resourceId
      expect(ready.downloadUrl).toBeUndefined();
      expect(ready.previewUrl).toBeUndefined();
      // 服务端签发的是 UUID；先固定格式再做 URL 拼接，避免把 Host 返回的
      // 任意字符串直接当成路径拼进测试请求。
      const resourceId = String(ready.resourceId);
      expect(resourceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      const resourceUrl = `${API_BASE}/proxy/resource/${encodeURIComponent(resourceId)}`;

      const first = await fetch(resourceUrl, {
        headers: { Cookie: `rb_access=${session.accessToken}` },
      });
      expect(first.status).toBe(200);
      const body = Buffer.from(await first.arrayBuffer());
      expect(body.equals(FILE)).toBe(true);

      const second = await fetch(resourceUrl, {
        headers: { Cookie: `rb_access=${session.accessToken}` },
      });
      expect(second.status).toBe(404);
      const secondBody = await second.json();
      expect(secondBody.error?.code).toBe('RESOURCE_NOT_FOUND');
    });

    it('opaque resourceId：Host 拒绝/失败不消耗单次授权，重试仍可成功下载', async () => {
      const requestId = `res-retry-${Date.now()}`;
      const ready = await requestDownload(clientWs, requestId, session.sessionId, '/data/retry.bin');
      const resourceId = String(ready.resourceId);
      expect(resourceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      const resourceUrl = `${API_BASE}/proxy/resource/${encodeURIComponent(resourceId)}`;

      // 第一次兑换：Host 返回错误 → 502，但资源授权不应被消费
      failNextProxyDownload = true;
      const failed = await fetch(resourceUrl, {
        headers: { Cookie: `rb_access=${session.accessToken}` },
      });
      expect(failed.status).toBe(502);
      const failedBody = await failed.json();
      expect(failedBody.error?.code).toBe('FILE_NOT_FOUND');

      // 第二次兑换同一 resourceId：Host 恢复正常 → 200 且内容完整
      const retried = await fetch(resourceUrl, {
        headers: { Cookie: `rb_access=${session.accessToken}` },
      });
      expect(retried.status).toBe(200);
      const body = Buffer.from(await retried.arrayBuffer());
      expect(body.equals(FILE)).toBe(true);

      // 成功消费后再次兑换 → 404
      const afterConsumed = await fetch(resourceUrl, {
        headers: { Cookie: `rb_access=${session.accessToken}` },
      });
      expect(afterConsumed.status).toBe(404);
    });

    it('opaque resourceId + Range：206 + Content-Range + 字节切片一致（下载续传走同一路由）', async () => {
      const requestId = `res-range-${Date.now()}`;
      const readyPromise = new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('等待 RESP_DOWNLOAD_READY 超时')), 5000);
        const onMessage = (data: unknown) => {
          const msg = JSON.parse(String(data));
          if (msg.type === 'RESP_DOWNLOAD_READY' && msg.payload?.requestId === requestId) {
            clearTimeout(timer);
            clientWs.off('message', onMessage);
            resolve(msg.payload);
          }
        };
        clientWs.on('message', onMessage);
      });

      clientWs.send(JSON.stringify({
        id: requestId,
        type: 'CMD_REQUEST_DOWNLOAD',
        payload: { requestId, filePath: '/data/test.bin' },
        timestamp: Date.now(),
        sessionId: session.sessionId,
      }));

      const ready = await readyPromise;
      const resourceUrl = `${API_BASE}/proxy/resource/${encodeURIComponent(String(ready.resourceId))}`;
      const res = await fetch(resourceUrl, {
        headers: {
          Cookie: `rb_access=${session.accessToken}`,
          Range: 'bytes=1000-1999',
        },
      });
      expect(res.status).toBe(206);
      expect(res.headers.get('content-range')).toBe(`bytes 1000-1999/${FILE_SIZE}`);
      expect(res.headers.get('accept-ranges')).toBe('bytes');
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.length).toBe(1000);
      expect(body.equals(FILE.subarray(1000, 2000))).toBe(true);
    });

    it('If-Range 匹配：继续按 Range 返回 206（正常续传）', async () => {
      const requestId = `res-ifrange-ok-${Date.now()}`;
      const ready = await requestDownload(clientWs, requestId, session.sessionId);
      const resourceUrl = `${API_BASE}/proxy/resource/${encodeURIComponent(String(ready.resourceId))}`;

      const res = await fetch(resourceUrl, {
        headers: {
          Cookie: `rb_access=${session.accessToken}`,
          Range: 'bytes=2000-2999',
          'If-Range': '"v1"',
        },
      });
      expect(res.status).toBe(206);
      expect(res.headers.get('content-range')).toBe(`bytes 2000-2999/${FILE_SIZE}`);
      expect(res.headers.get('etag')).toBe('"v1"');
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.equals(FILE.subarray(2000, 3000))).toBe(true);
    });

    it('If-Range 不匹配：忽略 Range 回 200 + 整份内容（文件已变化时不得拼接两个版本）', async () => {
      const requestId = `res-ifrange-stale-${Date.now()}`;
      const ready = await requestDownload(clientWs, requestId, session.sessionId);
      const resourceUrl = `${API_BASE}/proxy/resource/${encodeURIComponent(String(ready.resourceId))}`;

      const res = await fetch(resourceUrl, {
        headers: {
          Cookie: `rb_access=${session.accessToken}`,
          Range: 'bytes=2000-2999',
          // 校验器来自旧版本：代理必须丢弃 Range，否则客户端会把两个版本的
          // 字节拼成一个看似完整的文件
          'If-Range': '"v0-stale"',
        },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-range')).toBeNull();
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.length).toBe(FILE_SIZE);
      expect(body.equals(FILE)).toBe(true);
    });

    it('If-Range 弱校验器：不满足强比较，忽略 Range 回 200', async () => {
      const requestId = `res-ifrange-weak-${Date.now()}`;
      const ready = await requestDownload(clientWs, requestId, session.sessionId);
      const resourceUrl = `${API_BASE}/proxy/resource/${encodeURIComponent(String(ready.resourceId))}`;

      const res = await fetch(resourceUrl, {
        headers: {
          Cookie: `rb_access=${session.accessToken}`,
          Range: 'bytes=0-99',
          'If-Range': 'W/"v1"',
        },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-range')).toBeNull();
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.equals(FILE)).toBe(true);
    });

    describe('二进制帧路径 (P1-12)', () => {
      it('完整下载：200 + Content-Length + 内容一致（Host 经二进制 WS 帧回传分块）', async () => {
        const res = await fetch(
          `${API_BASE}/proxy/download/${session.sessionId}?filePath=${encodeURIComponent('/data/test-binary.bin')}`,
          { headers: { Authorization: `Bearer ${session.accessToken}` } },
        );
        expect(res.status).toBe(200);
        expect(res.headers.get('content-length')).toBe(String(FILE_SIZE));
        const body = Buffer.from(await res.arrayBuffer());
        expect(body.equals(FILE)).toBe(true);
        expect(res.headers.get('content-disposition') || '').toContain('attachment');
      });

      it('Range 下载：206 + Content-Range + 字节切片一致（二进制帧）', async () => {
        const res = await fetch(
          `${API_BASE}/proxy/download/${session.sessionId}?filePath=${encodeURIComponent('/data/test-binary.bin')}`,
          {
            headers: {
              Authorization: `Bearer ${session.accessToken}`,
              Range: 'bytes=1000-99999',
            },
          },
        );
        expect(res.status).toBe(206);
        expect(res.headers.get('content-range')).toBe(`bytes 1000-99999/${FILE_SIZE}`);
        const body = Buffer.from(await res.arrayBuffer());
        expect(body.length).toBe(99000);
        expect(body.equals(FILE.subarray(1000, 100000))).toBe(true);
      });

      it('预览：200 + Host 报告的 Content-Type 透传（二进制帧）', async () => {
        const res = await fetch(
          `${API_BASE}/proxy/preview/${session.sessionId}?filePath=${encodeURIComponent('/data/test-binary.bin')}`,
          { headers: { Authorization: `Bearer ${session.accessToken}` } },
        );
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('application/x-test-binary');
        const body = Buffer.from(await res.arrayBuffer());
        expect(body.equals(FILE)).toBe(true);
      });
    });

    // P0-03: 传输完整性负向测试 — seq 跳号/重复/提前 EOF/字节数不匹配
    describe('传输完整性校验 (P0-03 负向)', () => {
      // 基准 Host 处理器（外层 beforeAll 注册）——所有覆盖处理器的唯一 fallback 目标。
      // 不在每个测试内捕获 listeners('message')[0]，否则处理器会逐测试链式叠加。
      let baselineHandler: (data: unknown) => void;

      beforeAll(() => {
        baselineHandler = hostWs.listeners('message')[0] as (data: unknown) => void;
      });

      afterAll(() => {
        hostWs.removeAllListeners('message');
        hostWs.on('message', baselineHandler);
      });

      it('seq 跳号被拒绝：seq=0 → seq=2（跳号）导致传输 FAILED 且跳号帧内容不外泄', async () => {
        const integrityFile = '/data/test-integrity-seqgap.bin';
        hostWs.removeAllListeners('message');

        hostWs.on('message', (data) => {
          const msg = JSON.parse(data.toString());

          if (msg.type === 'CMD_REQUEST_DOWNLOAD' || msg.type === 'CMD_REQUEST_PREVIEW') {
            const { requestId } = msg.payload;
            const token = `tk-integrity-${++tokenSeq}`;
            issuedTokens.set(token, integrityFile);
            const isPreview = msg.type === 'CMD_REQUEST_PREVIEW';
            hostWs.send(
              JSON.stringify({
                id: 'resp-' + requestId,
                type: isPreview ? 'RESP_PREVIEW_READY' : 'RESP_DOWNLOAD_READY',
                payload: {
                  requestId,
                  [isPreview ? 'previewUrl' : 'downloadUrl']: `http://127.0.0.1:9/${isPreview ? 'preview' : 'download'}?token=${token}`,
                  fileName: 'test-integrity.bin',
                  fileSize: FILE_SIZE,
                  extension: 'bin',
                  category: 'text',
                  expiresAt: Date.now() + 60000,
                },
                timestamp: Date.now(),
              }),
            );
            return;
          }

          if (msg.type === 'CMD_FETCH_FILE') {
            const { transferId, token } = msg.payload;
            const filePath = issuedTokens.get(token);
            if (!filePath) return;
            issuedTokens.delete(token);

            // 两帧：seq=0（正常）→ seq=2（跳号，expectedSeq 仍为 1）
            const partA = Buffer.alloc(CHUNK, 0xaa);
            const droppedPart = Buffer.alloc(CHUNK, 0xbb);

            hostWs.send(encodeFileChunkFrame({
              transferId, seq: 0, eof: false,
              totalSize: FILE_SIZE, rangeStart: 0, rangeEnd: FILE_SIZE - 1,
              contentType: 'application/x-test', fileName: 'test.bin',
            }, partA));

            // seq=2 跳号（expectedSeq 为 1）—— Relay 必须拒绝并终止传输
            hostWs.send(encodeFileChunkFrame({
              transferId, seq: 2, eof: false,
            }, droppedPart));

            return;
          }

          baselineHandler(data);
        });

        // Relay 二进制路径对跳号采取 fail-fast：置 FAILED 并销毁 HTTP 连接，
        // 因此 fetch 或读取 body 可能抛错 —— 两种结果都证明跳号帧未被当作正常数据转发。
        let status: number | undefined;
        let receivedBytes = 0;
        let leakedDroppedBytes = false;
        try {
          const res = await fetch(
            `${API_BASE}/proxy/download/${session.sessionId}?filePath=${encodeURIComponent(integrityFile)}`,
            { headers: { Authorization: `Bearer ${session.accessToken}` } },
          );
          status = res.status;
          const reader = res.body?.getReader();
          if (reader) {
            try {
              for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                if (value) {
                  receivedBytes += value.length;
                  if (value.includes(0xbb)) leakedDroppedBytes = true;
                }
              }
            } catch {
              // 连接被 Relay 主动销毁 —— 预期行为
            }
          }
        } catch {
          // 连接在 fetch 阶段即被销毁 —— 同样预期
        }

        // 核心不变量：跳号帧的内容（0xbb）绝不能出现在响应体中
        expect(leakedDroppedBytes).toBe(false);
        if (status !== undefined) {
          // 头部在跳号被发现前已发送 → 200，但只可能包含 seq=0 的 256 KB
          expect(status).toBe(200);
          expect(receivedBytes).toBeLessThanOrEqual(CHUNK);
        }
      });

      it('重复 seq 被拒绝：seq=0 重复发送导致传输 FAILED 且重复帧内容不外泄', async () => {
        const integrityFile = '/data/test-integrity-dupe.bin';
        hostWs.removeAllListeners('message');

        hostWs.on('message', (data) => {
          const msg = JSON.parse(data.toString());

          if (msg.type === 'CMD_REQUEST_DOWNLOAD' || msg.type === 'CMD_REQUEST_PREVIEW') {
            const { requestId } = msg.payload;
            const token = `tk-integrity-${++tokenSeq}`;
            issuedTokens.set(token, integrityFile);
            hostWs.send(
              JSON.stringify({
                id: 'resp-' + requestId,
                type: 'RESP_DOWNLOAD_READY',
                payload: {
                  requestId,
                  downloadUrl: `http://127.0.0.1:9/download?token=${token}`,
                  fileName: 'test.bin',
                  fileSize: FILE_SIZE,
                  extension: 'bin',
                  category: 'text',
                  expiresAt: Date.now() + 60000,
                },
                timestamp: Date.now(),
              }),
            );
            return;
          }

          if (msg.type === 'CMD_FETCH_FILE') {
            const { transferId, token } = msg.payload;
            const filePath = issuedTokens.get(token);
            if (!filePath) return;
            issuedTokens.delete(token);

            // 两帧：seq=0（正常）→ seq=0（重复，expectedSeq 已为 1）
            const partA = Buffer.alloc(CHUNK, 0xaa);
            const droppedPart = Buffer.alloc(CHUNK, 0xbb);

            hostWs.send(encodeFileChunkFrame({
              transferId, seq: 0, eof: false,
              totalSize: FILE_SIZE, rangeStart: 0, rangeEnd: FILE_SIZE - 1,
              contentType: 'application/x-test', fileName: 'test.bin',
            }, partA));

            // seq=0 重复（expectedSeq 已为 1）—— Relay 必须拒绝并终止传输
            hostWs.send(encodeFileChunkFrame({
              transferId, seq: 0, eof: false,
            }, droppedPart));

            return;
          }

          baselineHandler(data);
        });

        // 重复 seq 同样触发 fail-fast：置 FAILED 并销毁 HTTP 连接
        let status: number | undefined;
        let receivedBytes = 0;
        let leakedDroppedBytes = false;
        try {
          const res = await fetch(
            `${API_BASE}/proxy/download/${session.sessionId}?filePath=${encodeURIComponent(integrityFile)}`,
            { headers: { Authorization: `Bearer ${session.accessToken}` } },
          );
          status = res.status;
          const reader = res.body?.getReader();
          if (reader) {
            try {
              for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                if (value) {
                  receivedBytes += value.length;
                  if (value.includes(0xbb)) leakedDroppedBytes = true;
                }
              }
            } catch {
              // 连接被 Relay 主动销毁 —— 预期行为
            }
          }
        } catch {
          // 连接在 fetch 阶段即被销毁 —— 同样预期
        }

        // 核心不变量：重复帧的内容（0xbb）绝不能出现在响应体中
        expect(leakedDroppedBytes).toBe(false);
        if (status !== undefined) {
          expect(status).toBe(200);
          expect(receivedBytes).toBeLessThanOrEqual(CHUNK);
        }
      });

      it('提前 EOF 被拒绝：bytes 不足时 eof=true → transfer FAILED', async () => {
        const integrityFile = '/data/test-integrity-eof.bin';
        hostWs.removeAllListeners('message');

        hostWs.on('message', (data) => {
          const msg = JSON.parse(data.toString());

          if (msg.type === 'CMD_REQUEST_DOWNLOAD' || msg.type === 'CMD_REQUEST_PREVIEW') {
            const { requestId } = msg.payload;
            const token = `tk-integrity-${++tokenSeq}`;
            issuedTokens.set(token, integrityFile);
            hostWs.send(
              JSON.stringify({
                id: 'resp-' + requestId,
                type: 'RESP_DOWNLOAD_READY',
                payload: {
                  requestId,
                  downloadUrl: `http://127.0.0.1:9/download?token=${token}`,
                  fileName: 'test.bin',
                  fileSize: FILE_SIZE,
                  extension: 'bin',
                  category: 'text',
                  expiresAt: Date.now() + 60000,
                },
                timestamp: Date.now(),
              }),
            );
            return;
          }

          if (msg.type === 'CMD_FETCH_FILE') {
            const { transferId, token } = msg.payload;
            const filePath = issuedTokens.get(token);
            if (!filePath) return;
            issuedTokens.delete(token);

            // 只发一个 chunk 但 eof=true（字节数不匹配）
            const CHUNK = 256 * 1024;
            const part0 = FILE.subarray(0, CHUNK);
            hostWs.send(encodeFileChunkFrame({
              transferId, seq: 0, eof: true,  // 提前 EOF！
              totalSize: FILE_SIZE, rangeStart: 0, rangeEnd: FILE_SIZE - 1,
              contentType: 'application/x-test', fileName: 'test.bin',
            }, Buffer.from(part0)));

            return;
          }

          baselineHandler(data);
        });

        const res = await fetch(
          `${API_BASE}/proxy/download/${session.sessionId}?filePath=${encodeURIComponent(integrityFile)}`,
          { headers: { Authorization: `Bearer ${session.accessToken}` } },
        );
        // 首帧即 EOF 且字节不足 → deliverChunk 完整性校验失败 →
        // onError 在 headersSent=false 时走 502 分支（确定性路径）
        expect(res.status).toBe(502);
        const json = await res.json();
        expect(json.error?.code).toBe('TUNNEL_ERROR');
      });

      it('字节数不匹配：发送多余字节后 eof=true → transfer FAILED', async () => {
        const integrityFile = '/data/test-integrity-overflow.bin';
        hostWs.removeAllListeners('message');

        hostWs.on('message', (data) => {
          const msg = JSON.parse(data.toString());

          if (msg.type === 'CMD_REQUEST_DOWNLOAD' || msg.type === 'CMD_REQUEST_PREVIEW') {
            const { requestId } = msg.payload;
            const token = `tk-integrity-${++tokenSeq}`;
            issuedTokens.set(token, integrityFile);
            hostWs.send(
              JSON.stringify({
                id: 'resp-' + requestId,
                type: 'RESP_DOWNLOAD_READY',
                payload: {
                  requestId,
                  downloadUrl: `http://127.0.0.1:9/download?token=${token}`,
                  fileName: 'test.bin',
                  fileSize: 100,  // 声称只有 100 字节
                  extension: 'bin',
                  category: 'text',
                  expiresAt: Date.now() + 60000,
                },
                timestamp: Date.now(),
              }),
            );
            return;
          }

          if (msg.type === 'CMD_FETCH_FILE') {
            const { transferId, token } = msg.payload;
            const filePath = issuedTokens.get(token);
            if (!filePath) return;
            issuedTokens.delete(token);

            // 发送 200 字节但声称只有 100 字节
            const overflowData = Buffer.alloc(200, 0xAB);
            hostWs.send(encodeFileChunkFrame({
              transferId, seq: 0, eof: true,
              totalSize: 100, rangeStart: 0, rangeEnd: 99,
              contentType: 'application/x-test', fileName: 'test.bin',
            }, overflowData));

            return;
          }

          baselineHandler(data);
        });

        const res = await fetch(
          `${API_BASE}/proxy/download/${session.sessionId}?filePath=${encodeURIComponent(integrityFile)}`,
          { headers: { Authorization: `Bearer ${session.accessToken}` } },
        );
        // 字节数不匹配：receivedBytes(200) !== expectedBytes(100) → 502
        expect(res.status).toBe(502);
        const json = await res.json();
        expect(json.error?.code).toBe('TUNNEL_ERROR');
      });
    });
  });

  describe('消息持久化双向语义 (移植自 manual-message-history.mjs)', () => {
    const clientReceived: any[] = [];
    let clientMsgId: string;
    let hostMsgId: string;

    beforeAll(() => {
      clientWs.on('message', (d) => {
        const m = JSON.parse(d.toString());
        if (m.type === 'MSG_TEXT') clientReceived.push(m);
      });
    });

    it('Host→Client 在线送达，id 原样保留，Relay 注入 sessionId', async () => {
      clientMsgId = 'cmsg-' + Date.now();
      clientWs.send(
        JSON.stringify({
          id: clientMsgId,
          type: 'MSG_TEXT',
          payload: { content: '来自客户端' },
          timestamp: Date.now(),
          sessionId: session.sessionId,
        }),
      );

      // Host→Client 只带 clientId，不带 sessionId —— 模拟桌面端真实行为
      hostMsgId = 'hmsg-' + Date.now();
      hostWs.send(
        JSON.stringify({
          id: hostMsgId,
          type: 'MSG_TEXT',
          payload: { content: '来自主机', clientId: session.clientId, senderLabel: 'msg-test' },
          timestamp: Date.now(),
        }),
      );

      await wait(500);

      const live = clientReceived.find((m) => m.id === hostMsgId);
      expect(live).toBeTruthy();
      expect(live.sessionId).toBe(session.sessionId);
    });

    it('双向消息均已持久化，主键与线上 id 一致，方向语义正确', async () => {
      const histResp = await fetch(`${API_BASE}/messages/${session.sessionId}?limit=50`, {
        headers: { Authorization: `Bearer ${session.accessToken}` },
      }).then((r) => r.json());
      const rows = histResp.data || [];

      const clientRow = rows.find((m: any) => m.id === clientMsgId);
      expect(clientRow).toBeTruthy();
      expect(clientRow.direction).toBe('client_to_host');

      const hostRow = rows.find((m: any) => m.id === hostMsgId);
      expect(hostRow).toBeTruthy();
      expect(hostRow.direction).toBe('host_to_client');
    });

    it('同 id 重发不产生重复行', async () => {
      clientWs.send(
        JSON.stringify({
          id: clientMsgId,
          type: 'MSG_TEXT',
          payload: { content: '来自客户端' },
          timestamp: Date.now(),
          sessionId: session.sessionId,
        }),
      );
      await wait(400);
      const histResp2 = await fetch(`${API_BASE}/messages/${session.sessionId}?limit=50`, {
        headers: { Authorization: `Bearer ${session.accessToken}` },
      }).then((r) => r.json());
      const dupCount = (histResp2.data || []).filter((m: any) => m.id === clientMsgId).length;
      expect(dupCount).toBe(1);
    });
  });

  describe('文件上传消息持久化 (问题 A/B 修复)', () => {
    it('RESP_UPLOAD_ACK 被 Relay 持久化为 type:file 消息，content 为文件名，方向为 client_to_host', async () => {
      const uploadId = 'upload-' + Date.now();
      hostWs.send(
        JSON.stringify({
          id: 'ack-' + Date.now(),
          type: 'RESP_UPLOAD_ACK',
          payload: {
            uploadId,
            fileName: 'report.pdf',
            savedPath: 'C:/fake/report.pdf',
            fileSize: 12345,
            clientId: session.clientId,
            sessionId: session.sessionId,
          },
          timestamp: Date.now(),
        }),
      );
      await wait(400);

      const histResp = await fetch(`${API_BASE}/messages/${session.sessionId}?limit=50`, {
        headers: { Authorization: `Bearer ${session.accessToken}` },
      }).then((r) => r.json());
      const row = (histResp.data || []).find((m: any) => m.id === uploadId);
      expect(row).toBeTruthy();
      expect(row.type).toBe('file');
      expect(row.content).toBe('report.pdf');
      expect(row.direction).toBe('client_to_host');
    });
  });

  describe('REST 回退路由字段注入 (移植自 manual-rest-fallback-routing.mjs)', () => {
    const hostReceived: any[] = [];
    const clientReceived: any[] = [];
    let restMessageId: string;
    let restMessageId2: string;

    beforeAll(() => {
      hostWs.on('message', (d) => {
        const m = JSON.parse(d.toString());
        if (m.type === 'MSG_TEXT') hostReceived.push(m);
      });
      clientWs.on('message', (d) => {
        const m = JSON.parse(d.toString());
        if (m.type === 'MSG_TEXT') clientReceived.push(m);
      });
    });

    it('Client→Host REST 回退：id/messageId/senderType/clientId/sessionId 均正确注入', async () => {
      const restResp = await post(
        `/messages/${session.sessionId}`,
        { content: 'rest from client' },
        { Authorization: `Bearer ${session.accessToken}` },
      );
      restMessageId = restResp.data.id;
      await wait(400);

      const onHost = hostReceived.find((m) => m.id === restMessageId);
      expect(onHost).toBeTruthy();
      expect(onHost.payload?.messageId).toBe(restMessageId);
      expect(onHost.payload?.senderType).toBe('client');
      expect(onHost.payload?.clientId).toBe(session.clientId);
      expect(onHost.sessionId).toBe(session.sessionId);
    });

    it('Host→Client REST 回退：id/messageId/senderType/sessionId 均正确注入', async () => {
      const restResp2 = await post(
        `/messages/${session.sessionId}`,
        { content: 'rest from host' },
        { Authorization: `Bearer ${session.hostToken}` },
      );
      restMessageId2 = restResp2.data.id;
      await wait(400);

      const onClient = clientReceived.find((m) => m.id === restMessageId2);
      expect(onClient).toBeTruthy();
      expect(onClient.payload?.messageId).toBe(restMessageId2);
      expect(onClient.payload?.senderType).toBe('host');
      expect(onClient.sessionId).toBe(session.sessionId);
    });

    it('两条 REST 回退消息均出现在历史记录中（去重键统一）', async () => {
      const hist = await fetch(`${API_BASE}/messages/${session.sessionId}?limit=50`, {
        headers: { Authorization: `Bearer ${session.accessToken}` },
      }).then((r) => r.json());
      const rows = hist.data || [];
      expect(rows.find((m: any) => m.id === restMessageId)).toBeTruthy();
      expect(rows.find((m: any) => m.id === restMessageId2)).toBeTruthy();
    });
  });

  describe('Host 断线重连路由重建 (移植自 manual-host-reconnect.mjs)', () => {
    const clientEvents: string[] = [];
    const hostCmds: any[] = [];

    beforeAll(() => {
      clientWs.on('message', (d) => {
        const m = JSON.parse(d.toString());
        clientEvents.push(m.type);
      });
      hostWs.on('message', (d) => {
        const m = JSON.parse(d.toString());
        if (m.type === 'CMD_LIST_DIR') hostCmds.push(m);
      });
    });

    it('Host 掉线后 Client 收到 HOST_OFFLINE', async () => {
      hostWs.close(4000, 'simulate drop');
      await wait(300);
      expect(clientEvents).toContain('HOST_OFFLINE');
    });

    it('Host 重连后 Client 收到 HOST_ONLINE 广播（无需 Client 重连）', async () => {
      hostWs = await openWs(session.hostToken, 'host');
      hostWs.on('message', (d) => {
        const m = JSON.parse(d.toString());
        if (m.type === 'CMD_LIST_DIR') hostCmds.push(m);
      });
      await wait(300);
      expect(clientEvents).toContain('HOST_ONLINE');
    });

    it('Host 重连后路由映射已重建：Client 直接发 CMD，Host 收到并被注入 clientId', async () => {
      clientWs.send(
        JSON.stringify({
          id: 'rc-msg-1',
          type: 'CMD_LIST_DIR',
          payload: { path: '/tmp', requestId: 'rc-req-1' },
          timestamp: Date.now(),
        }),
      );
      await wait(300);
      expect(clientEvents).not.toContain('ERROR');
      expect(hostCmds.length).toBeGreaterThan(0);
      expect(hostCmds[0].payload.clientId).toBe(session.clientId);
    });
  });

  describe('GET /messages/client/history 跨会话聚合不应被吊销会话过滤 (问题 B 修复)', () => {
    // 复用本文件已注册的 session.hostToken/hostId——不再额外调用 /auth/register-host，
    // 否则会和 createSession('flow') 以及 relay-roundtrip.test.ts 一起超出 5/分钟/IP 限流
    // （见本文件顶部注释）。用一个全新 clientId 在同一个 host 下走两次 PIN 连接，
    // 不影响本文件其它场景依赖的 session.clientId。
    it('client↔host 之间一个更早会话被吊销后，该会话里的消息仍出现在聚合历史里', async () => {
      const clientId = 'revoke-hist-client-' + Date.now();

      // 1. 生成 PIN1，用固定 clientId 连接同一个 host → session1
      const pin1 = await post('/auth/generate-pin', { expiresIn: 300 }, { Authorization: `Bearer ${session.hostToken}` });
      const { data: conn1, accessToken: accessToken1 } = await postWithCookies('/auth/connect', {
        pin: pin1.data.pin,
        clientId,
        clientLabel: 'revoke-hist',
      });
      const sessionId1 = conn1.data.sessionId;

      // 2. 在 session1 里发一条 client_to_host 消息（走真实 WS，确保走真实持久化路径）
      const clientWs1 = await openWs(accessToken1, 'client');
      await wait(200);
      const msgId = 'old-msg-' + Date.now();
      clientWs1.send(
        JSON.stringify({
          id: msgId,
          type: 'MSG_TEXT',
          payload: { content: '吊销前发的消息' },
          timestamp: Date.now(),
          sessionId: sessionId1,
        }),
      );
      await wait(300);
      clientWs1.close();

      // 3. 吊销 session1
      const revokeRes = await fetch(`${API_BASE}/auth/revoke/${sessionId1}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${session.hostToken}` },
      }).then((r) => r.json());
      expect(revokeRes.success).toBe(true);

      // 4. 同一个 clientId 用新 PIN 再连一次（同一个 host）→ session2
      const pin2 = await post('/auth/generate-pin', { expiresIn: 300 }, { Authorization: `Bearer ${session.hostToken}` });
      const { accessToken: accessToken2 } = await postWithCookies('/auth/connect', {
        pin: pin2.data.pin,
        clientId,
        clientLabel: 'revoke-hist',
      });

      // 5. 用 session2 的 token 拉跨会话历史——session1 已吊销，但里面的消息应该仍然可见
      const histResp = await fetch(`${API_BASE}/messages/client/history?limit=200`, {
        headers: { Authorization: `Bearer ${accessToken2}` },
      }).then((r) => r.json());
      const row = (histResp.data || []).find((m: any) => m.id === msgId);
      expect(row).toBeTruthy();
      expect(row.direction).toBe('client_to_host');
      expect(row.sessionId).toBe(sessionId1);
    });
  });
});
