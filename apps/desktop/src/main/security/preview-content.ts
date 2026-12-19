/**
 * 预览内容校验（扩展名 vs 文件头）
 *
 * 扩展名只是文件名的一部分，不能证明内容是什么。预览会把字节交给浏览器
 * 渲染：一个命名为 `.pdf`、内容却是 HTML/JS 的文件一旦被内联打开，就等于让
 * 远端内容在应用源下执行。Relay 代理与本地文件服务器都会按扩展名设置
 * Content-Type，所以「按扩展名信任内容」是预览路径上唯一剩下的注入面。
 *
 * 这里在签发预览令牌之前读文件头确认内容类型。校验策略：
 * - PDF：必须命中 `%PDF-`（允许前导空白/BOM），否则拒绝；
 * - 其他已知二进制格式：签名与扩展名不一致时拒绝（例如 `.png` 里其实是 PDF）；
 * - 无法识别签名（文本、未知格式）：放行，由后续的 Content-Type 与
 *   `X-Content-Type-Options: nosniff` 兜底。
 *
 * 只读文件头，开销与文件大小无关；失败一律 fail-closed（拒绝预览）。
 */
import { open, type FileHandle } from 'node:fs/promises';
import { SIGNATURE_PROBE_BYTES, checkExtensionContent, looksLikePdf } from '@remotebridge/shared';

/** 判定所需字节数：PDF 允许前导空白，最多看 1024 字节；其余格式 16 字节足够 */
const HEADER_BYTES = 1024;

export type PreviewContentVerdict =
  | { ok: true }
  | { ok: false; code: 'CONTENT_MISMATCH'; message: string };

/** 允许预览的内容类型（扩展名 → 说明），用于错误文案 */
function describeExtension(ext: string): string {
  if (ext === 'pdf') return 'PDF';
  return ext ? `.${ext}` : '该类型';
}

/**
 * 校验文件内容与扩展名是否一致。
 *
 * 读取失败（权限、文件被删除等）返回不通过——调用方无法确认内容，就不应
 * 签发预览授权。
 */
export async function verifyPreviewContent(
  filePath: string,
  extension: string,
): Promise<PreviewContentVerdict> {
  const ext = extension.replace(/^\./, '').toLowerCase();
  let handle: FileHandle;
  try {
    handle = await open(filePath, 'r');
  } catch {
    return { ok: false, code: 'CONTENT_MISMATCH', message: '无法读取文件内容，已阻止预览' };
  }

  let head: Uint8Array;
  try {
    const buffer = Buffer.allocUnsafe(HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0);
    head = buffer.subarray(0, bytesRead);
  } catch {
    return { ok: false, code: 'CONTENT_MISMATCH', message: '无法读取文件内容，已阻止预览' };
  } finally {
    await handle.close().catch(() => {});
  }

  if (ext === 'pdf') {
    return looksLikePdf(head)
      ? { ok: true }
      : {
          ok: false,
          code: 'CONTENT_MISMATCH',
          message: '文件内容不是有效的 PDF，已阻止预览',
        };
  }

  const probe = head.length > SIGNATURE_PROBE_BYTES
    ? head.subarray(0, SIGNATURE_PROBE_BYTES)
    : head;
  if (checkExtensionContent(ext, probe) === 'mismatch') {
    return {
      ok: false,
      code: 'CONTENT_MISMATCH',
      message: `文件内容与 ${describeExtension(ext)} 扩展名不符，已阻止预览`,
    };
  }

  return { ok: true };
}
