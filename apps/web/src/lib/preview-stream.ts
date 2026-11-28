import { RELAY_API_URL } from './env';

/**
 * 全页预览的文件获取。
 *
 * 预览页是独立标签页，若再开一条同 clientId 的 WebSocket，会覆盖主页面在
 * connection-registry 里的连接，导致主页面收不到 Host 消息、并在预览页关闭时
 * 收到 CLIENT_LEFT。这里统一走 Relay 的预览代理：cookie 鉴权、由 Relay 向 Host
 * 发起 CMD_REQUEST_PREVIEW 并流式回传，不需要页面自己持有 WS。
 */

export interface PreviewStreamResult {
  blob: Blob;
  contentType: string;
  byteLength: number;
}

export function buildPreviewUrl(sessionId: string, filePath: string): string {
  // RELAY_API_URL 已包含 /api/v1，不能再以 "/" 开头的绝对路径覆盖它
  const params = new URLSearchParams({ filePath });
  return `${RELAY_API_URL}/proxy/preview/${encodeURIComponent(sessionId)}?${params.toString()}`;
}

export async function streamPreviewToBlob(
  url: string,
  options: { signal?: AbortSignal; onProgress?: (percent: number) => void } = {},
): Promise<PreviewStreamResult> {
  const response = await fetch(url, { credentials: 'include', signal: options.signal });

  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const body = await response.json() as { error?: { message?: string } };
      if (body?.error?.message) message = body.error.message;
    } catch {
      // 非 JSON 错误响应，保留 HTTP 状态
    }
    throw new Error(message);
  }

  const contentType = response.headers.get('content-type') || 'application/octet-stream';
  const declared = Number(response.headers.get('content-length')) || 0;
  const chunks: Uint8Array[] = [];
  let received = 0;

  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      if (declared > 0) {
        options.onProgress?.(Math.min(99, Math.round((received / declared) * 100)));
      }
    }
  } else {
    // 极旧浏览器没有 body reader：退化为一次性读取
    const buffer = new Uint8Array(await response.arrayBuffer());
    chunks.push(buffer);
    received = buffer.length;
  }

  // 截断的响应不能交给查看器——否则会静默显示半份文件
  if (declared > 0 && received !== declared) {
    throw new Error(`预览数据不完整: received=${received}, expected=${declared}`);
  }

  options.onProgress?.(100);
  return {
    blob: new Blob(chunks as BlobPart[], { type: contentType }),
    contentType,
    byteLength: received,
  };
}
