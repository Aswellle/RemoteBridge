/**
 * 有上限的响应体读取
 *
 * 预览请求会带 `Range` 头，但服务器可能忽略它返回 200 + 整份文件。此时直接
 * `response.blob()` 会把整个文件读进内存——100MB 的日志足以让标签页崩溃。
 * 这里读满上限就取消流，保证内存占用与文件大小无关。
 */
export async function readBoundedResponse(response: Response, limit: number): Promise<Blob> {
  const contentType = response.headers.get('content-type') || 'application/octet-stream';
  if (!response.body) {
    // 极旧浏览器没有 body reader：只能整份读，调用方需自行判断是否可接受
    return new Blob([await response.arrayBuffer()], { type: contentType });
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const remaining = limit - received;
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        received = limit;
        break;
      }
      chunks.push(value);
      received += value.byteLength;
    }
  } finally {
    // 提前 break 时必须取消，否则连接会一直挂着读完剩余内容
    void reader.cancel().catch(() => {});
  }

  return new Blob(chunks as BlobPart[], { type: contentType });
}
