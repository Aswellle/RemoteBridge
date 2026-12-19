/**
 * 文件内容签名（magic bytes）识别
 *
 * 扩展名来自文件名，不能作为「内容是什么」的证据。预览路径尤其敏感：
 * 一个命名为 `.pdf`、内容却是 HTML/JS 的文件如果被内联渲染，等于让远端内容
 * 在应用源下执行。这里提供最小的一组二进制签名，供 Host 与 Web 两端在
 * 「把字节交给浏览器渲染」之前做一次内容确认。
 *
 * 设计取舍：
 * - 只识别确定性强、头部固定位置的格式；文本类（txt/md/源码）没有可靠签名，
 *   一律返回 `unknown`，由调用方决定是否接受。
 * - 不解析文件结构，只看前若干字节；一次读取不超过 16 字节，对传输路径没有
 *   可测量的开销。
 * - 表驱动：新增可预览的二进制格式时只在这里加一行，两端同时生效。
 */

/** PDF 文件头：`%PDF-` */
export const PDF_MAGIC = '%PDF-';

/** 判定内容签名所需的最大字节数（当前最长的是 `ftyp` 系列，偏移 4 起 4 字节） */
export const SIGNATURE_PROBE_BYTES = 16;

export type SignatureKind =
  | 'pdf'
  | 'png'
  | 'jpeg'
  | 'gif'
  | 'webp'
  | 'mp4'
  | 'webm';

export interface DetectedSignature {
  kind: SignatureKind;
  mime: string;
}

interface SignatureRule {
  kind: SignatureKind;
  mime: string;
  /** 从 `offset` 开始必须逐字节相等的 ASCII/字节序列 */
  offset: number;
  bytes: readonly number[];
}

/** 顺序无关（各规则偏移不同、前缀互不重叠），命中即返回 */
const SIGNATURE_RULES: readonly SignatureRule[] = [
  { kind: 'pdf', mime: 'application/pdf', offset: 0, bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] },
  { kind: 'png', mime: 'image/png', offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { kind: 'jpeg', mime: 'image/jpeg', offset: 0, bytes: [0xff, 0xd8, 0xff] },
  { kind: 'gif', mime: 'image/gif', offset: 0, bytes: [0x47, 0x49, 0x46, 0x38] },
  // RIFF....WEBP
  { kind: 'webp', mime: 'image/webp', offset: 8, bytes: [0x57, 0x45, 0x42, 0x50] },
  // ISO BMFF：....ftyp
  { kind: 'mp4', mime: 'video/mp4', offset: 4, bytes: [0x66, 0x74, 0x79, 0x70] },
  // Matroska/WebM EBML 头
  { kind: 'webm', mime: 'video/webm', offset: 0, bytes: [0x1a, 0x45, 0xdf, 0xa3] },
];

/** 扩展名 → 期望的签名种类（同一签名可对应多个扩展名） */
const EXTENSION_KINDS: Readonly<Record<string, SignatureKind>> = {
  pdf: 'pdf',
  png: 'png',
  jpg: 'jpeg',
  jpeg: 'jpeg',
  gif: 'gif',
  webp: 'webp',
  mp4: 'mp4',
  m4v: 'mp4',
  webm: 'webm',
};

function toBytes(source: Uint8Array | ArrayBuffer): Uint8Array {
  return source instanceof Uint8Array ? source : new Uint8Array(source);
}

function matchesRule(bytes: Uint8Array, rule: SignatureRule): boolean {
  const end = rule.offset + rule.bytes.length;
  if (bytes.length < end) return false;
  for (let i = 0; i < rule.bytes.length; i++) {
    if (bytes[rule.offset + i] !== rule.bytes[i]) return false;
  }
  return true;
}

/**
 * 识别二进制内容签名。
 *
 * 只读取传入字节的前 16 字节（调用方通常只需传头部），无法识别时返回 null。
 */
export function detectSignature(source: Uint8Array | ArrayBuffer | null | undefined): DetectedSignature | null {
  if (!source) return null;
  const bytes = toBytes(source);
  if (bytes.length === 0) return null;
  const head = bytes.length > SIGNATURE_PROBE_BYTES ? bytes.subarray(0, SIGNATURE_PROBE_BYTES) : bytes;
  for (const rule of SIGNATURE_RULES) {
    if (matchesRule(head, rule)) return { kind: rule.kind, mime: rule.mime };
  }
  return null;
}

/**
 * 内容是否是 PDF。
 *
 * 允许前导空白/BOM：部分生成工具会在 `%PDF-` 前写入少量填充，PDF 规范要求
 * 文件头位于前 1024 字节内。这里只跳过 ASCII 空白与 UTF-8 BOM，避免把
 * 「看起来像 PDF 的文本」也放行。
 */
export function looksLikePdf(source: Uint8Array | ArrayBuffer | null | undefined): boolean {
  if (!source) return false;
  const bytes = toBytes(source);
  if (bytes.length === 0) return false;
  const max = Math.min(bytes.length, 1024);
  let start = 0;
  // UTF-8 BOM
  if (max >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  while (start < max && (bytes[start] === 0x20 || bytes[start] === 0x09 || bytes[start] === 0x0a || bytes[start] === 0x0d)) {
    start++;
  }
  const magic = PDF_MAGIC;
  if (start + magic.length > max) return false;
  for (let i = 0; i < magic.length; i++) {
    if (bytes[start + i] !== magic.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * 扩展名声明的内容类型与字节签名是否一致。
 *
 * - `ok`：签名匹配该扩展名
 * - `mismatch`：字节是另一种已知二进制格式（如 `.pdf` 里其实是 PNG）
 * - `unknown`：没有可识别的二进制签名（文本、未知格式，或头部字节不足）
 *
 * 对「必须确认是 PDF」的调用方，`unknown` 应视为不通过。
 */
export function checkExtensionContent(
  extension: string,
  source: Uint8Array | ArrayBuffer | null | undefined,
): 'ok' | 'mismatch' | 'unknown' {
  const ext = extension.replace(/^\./, '').toLowerCase();
  const expected = EXTENSION_KINDS[ext];
  if (!expected) return 'unknown';
  if (ext === 'pdf' && looksLikePdf(source)) return 'ok';
  const detected = detectSignature(source);
  if (!detected) return 'unknown';
  return detected.kind === expected ? 'ok' : 'mismatch';
}
