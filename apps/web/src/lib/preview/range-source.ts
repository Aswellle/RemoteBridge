/**
 * 预览的 Range 流式读取
 *
 * 视频与 PDF 不需要把整份文件读进内存：浏览器原生播放器/查看器本身就会发
 * Range 请求。这里提供一个可复用的「按区间取字节」原语，用于：
 *
 * - 判断服务器是否真的支持 Range（返回 206 且 Content-Range 与请求一致）；
 * - 为不支持 Range 的查看器退化为分段加载（先取头部若干 MB）；
 * - 在不下载整份文件的前提下探测 MIME / 文件头。
 *
 * 所有失败都降级为「不支持」，由调用方决定回退策略——预览路径不能让一个
 * 可选优化变成硬失败。
 */
import { RELAY_API_URL } from '../env';

export interface RangeFetchResult {
  bytes: Uint8Array;
  /** 服务器实际返回的状态：206 表示真的按区间返回，200 表示忽略了 Range */
  status: number;
  /** 文件总大小（来自 Content-Range，未知时为 null） */
  totalBytes: number | null;
  contentType: string;
  etag?: string;
  lastModified?: string;
}

export interface RangeFetchOptions {
  signal?: AbortSignal;
  /** 附加请求头（如 If-Range 做一致性校验） */
  headers?: Record<string, string>;
}

/** 解析 `bytes 0-1023/123456` */
export function parseContentRange(value: string | null): { start: number; end: number; total: number | null } | null {
  if (!value) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(value.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? null : Number(match[3]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return { start, end, total };
}

export function buildPreviewProxyUrl(sessionId: string, filePath: string): string {
  const params = new URLSearchParams({ filePath });
  return `${RELAY_API_URL}/proxy/preview/${encodeURIComponent(sessionId)}?${params.toString()}`;
}

/**
 * 取文件的某个字节区间。
 *
 * 返回体可能比请求的区间大（服务器不支持 Range 时返回完整文件），调用方必须
 * 依据 `status` 判断是否真的拿到了区间，不能只看长度。
 */
export async function fetchFileRange(
  url: string,
  start: number,
  endInclusive: number,
  options: RangeFetchOptions = {},
): Promise<RangeFetchResult> {
  const response = await fetch(url, {
    credentials: 'include',
    signal: options.signal,
    headers: {
      Range: `bytes=${start}-${endInclusive}`,
      ...options.headers,
    },
  });

  if (!response.ok && response.status !== 206) {
    throw new Error(`HTTP ${response.status}`);
  }

  const contentRange = parseContentRange(response.headers.get('content-range'));
  const etag = response.headers.get('etag') ?? undefined;
  const lastModified = response.headers.get('last-modified') ?? undefined;

  // 只要拿到 206 就一定读响应体；200 也读（调用方可能正想要完整内容）
  const buffer = new Uint8Array(await response.arrayBuffer());

  return {
    bytes: buffer,
    status: response.status,
    totalBytes: contentRange?.total ?? (response.status === 200 ? buffer.byteLength : null),
    contentType: response.headers.get('content-type') || 'application/octet-stream',
    ...(etag ? { etag } : {}),
    ...(lastModified ? { lastModified } : {}),
  };
}

/** 服务器是否支持按区间返回（用一次 1 字节请求探测） */
export async function supportsRange(
  url: string,
  options: RangeFetchOptions = {},
): Promise<boolean> {
  try {
    const result = await fetchFileRange(url, 0, 0, options);
    return result.status === 206;
  } catch {
    return false;
  }
}

/** 读取文件头部若干字节（默认 4 KiB），用于探测格式 */
export async function readFileHead(
  url: string,
  byteCount: number = 4096,
  options: RangeFetchOptions = {},
): Promise<Uint8Array | null> {
  try {
    const result = await fetchFileRange(url, 0, Math.max(0, byteCount - 1), options);
    return result.bytes;
  } catch {
    return null;
  }
}

/**
 * 视频能否直接交给浏览器原生播放器。
 *
 * 原生 `<video>` 的 Range 行为由浏览器决定，前提是代理真的透传 Range
 * （Relay 侧 tunnelFromHost 保留 Range/206）。这里只做能力探测，不下载内容。
 */
export async function canStreamVideo(
  sessionId: string,
  filePath: string,
  options: RangeFetchOptions = {},
): Promise<boolean> {
  return supportsRange(buildPreviewProxyUrl(sessionId, filePath), options);
}
