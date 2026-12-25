/**
 * Web Share API 封装。
 *
 * 只在用户明确点击“分享”且文件内容已加载到内存时调用；为避免把大文件
 * 整体读入内存，超过上限或分段预览（仅前 1MB）一律不提供分享入口。
 */

export const SHARE_MAX_BYTES = 25 * 1024 * 1024;

export function isShareSupported(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.share === 'function';
}

export function canShareFile(fileSize: number, isPartial: boolean, downloadAllowed = true): boolean {
  return downloadAllowed
    && isShareSupported()
    && typeof navigator.canShare === 'function'
    && !isPartial
    && Number.isFinite(fileSize)
    && fileSize > 0
    && fileSize <= SHARE_MAX_BYTES;
}

/** 仅用于让系统分享面板正确识别文件类型；未知扩展名回退为二进制 */
export function mimeTypeForExtension(extension: string): string {
  const ext = extension.toLowerCase().replace(/^\./, '');
  const map: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    pdf: 'application/pdf',
    txt: 'text/plain',
    md: 'text/markdown',
    json: 'application/json',
    csv: 'text/csv',
    mp4: 'video/mp4',
    mp3: 'audio/mpeg',
  };
  return map[ext] ?? 'application/octet-stream';
}

/**
 * 调用系统分享面板。用户取消返回 false（不视为错误）；不支持或无法分享文件
 * 也返回 false，由调用方决定是否提示。
 */
export async function shareFileData(params: {
  fileName: string;
  mimeType: string;
  data: ArrayBuffer;
}): Promise<boolean> {
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') return false;

  const file = new File([params.data], params.fileName, {
    type: params.mimeType || 'application/octet-stream',
  });

  if (typeof navigator.canShare === 'function' && !navigator.canShare({ files: [file] })) {
    return false;
  }

  try {
    await navigator.share({ files: [file], title: params.fileName });
    return true;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return false;
    throw err;
  }
}
