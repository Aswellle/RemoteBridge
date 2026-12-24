import type { FileEntry } from '@remotebridge/shared';

/**
 * 前端侧的共享目录权限推算（与 Host 端判定规则保持一致）：
 * - 列目录/浏览权限：取匹配路径最长（最具体）的白名单根 permission；
 * - 下载权限（与 Host `CMD_REQUEST_DOWNLOAD` 一致）：只要文件落在任一
 *   `permission === 'download'` 的白名单根内即可下载（嵌套根各自独立生效）。
 *
 * 子目录列表响应（`CMD_LIST_DIR`）的 `FileEntry.permission` 为 undefined，
 * 若不依据根白名单推算，只读目录的子目录会被误判为可下载。
 */
export type SharedRootEntry = Pick<FileEntry, 'path' | 'type' | 'permission'> & { name?: string };

function normalizeForMatch(p: string): { value: string; windows: boolean } {
  const raw = p.trim();
  const windows = /^[a-zA-Z]:/.test(raw) || raw.includes('\\');
  let v = windows ? raw.replace(/\\/g, '/') : raw;
  if (windows) v = v.toLowerCase();
  // 去掉末尾多余分隔符（保留根 '/' 或 'c:/' 的可比形态）
  while (v.length > 1 && v.endsWith('/') && !/^[a-z]:\/$/i.test(v)) {
    v = v.slice(0, -1);
  }
  return { value: v, windows };
}

interface NormalizedPath {
  value: string;
  windows: boolean;
}

function isWithinNormalized(target: NormalizedPath, root: NormalizedPath): boolean {
  if (target.windows !== root.windows) return false;
  if (target.value === root.value) return true;
  const prefix = root.value.endsWith('/') ? root.value : `${root.value}/`;
  return target.value.startsWith(prefix);
}

export function isPathWithinRoot(targetPath: string, rootPath: string): boolean {
  if (!targetPath || !rootPath) return false;
  return isWithinNormalized(normalizeForMatch(targetPath), normalizeForMatch(rootPath));
}

/** 预归一化可下载根列表，避免批量判定退化为 O(N*M) 次正则分配 */
export function buildDownloadRootPrefixes(sharedRoots: readonly SharedRootEntry[]): NormalizedPath[] {
  return sharedRoots
    .filter((root) => root.path && root.permission === 'download')
    .map((root) => normalizeForMatch(root.path));
}

export function canDownloadFileWithPrefixes(
  entry: Pick<FileEntry, 'path' | 'type' | 'permission'>,
  downloadPrefixes: readonly NormalizedPath[],
  hasAnyRoots: boolean,
): boolean {
  if (entry.type !== 'file') return false;
  if (entry.permission === 'readonly') return false;
  if (!hasAnyRoots) return true;
  if (downloadPrefixes.length === 0) return false;
  const target = normalizeForMatch(entry.path);
  for (const root of downloadPrefixes) {
    if (isWithinNormalized(target, root)) return true;
  }
  return false;
}

/** 当前目录的浏览权限（最长前缀根匹配）；无法从已知白名单判定时返回 undefined */
export function resolveBrowsePermission(
  currentPath: string | null | undefined,
  sharedRoots: readonly SharedRootEntry[],
): 'readonly' | 'download' | undefined {
  if (!currentPath) return undefined;
  let best: { len: number; permission: 'readonly' | 'download' } | null = null;
  for (const root of sharedRoots) {
    if (!root.path || !root.permission) continue;
    if (!isPathWithinRoot(currentPath, root.path)) continue;
    const len = normalizeForMatch(root.path).value.length;
    if (!best || len > best.len) {
      best = { len, permission: root.permission };
    }
  }
  return best?.permission;
}

/**
 * 文件是否可下载：
 * - 已有根白名单时按 Host 规则（任一可下载根覆盖即可）判定；
 * - 尚未拉到根白名单时退回条目自带 permission（根列表响应中文件自带 permission）。
 */
export function canDownloadFile(
  entry: Pick<FileEntry, 'path' | 'type' | 'permission'>,
  sharedRoots: readonly SharedRootEntry[],
): boolean {
  if (entry.type !== 'file') return false;
  if (entry.permission === 'readonly') return false;
  if (sharedRoots.length === 0) return true;
  return sharedRoots.some(
    (root) => root.permission === 'download' && isPathWithinRoot(entry.path, root.path),
  );
}
