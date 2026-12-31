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
  // Host 下发的有效权限（已按 realpath 与可下载根计算）优先，保证嵌套根与符号链接判定与 Host 一致
  if (entry.permission === 'readonly') return false;
  if (entry.permission === 'download') return true;
  // 条目未携带权限（旧版 Host 或非列表来源路径）时按根白名单推算；
  // 根白名单也未加载时按不可下载处理（fail-closed，最终授权仍由 Host 把关）
  if (!hasAnyRoots || downloadPrefixes.length === 0) return false;
  const target = normalizeForMatch(entry.path);
  for (const root of downloadPrefixes) {
    if (isWithinNormalized(target, root)) return true;
  }
  return false;
}

/**
 * 当前目录的有效下载权限（与 Host 下载授权同源：任一可下载根覆盖即为 download，
 * 否则匹配到只读根为 readonly）；无法从已知白名单判定时返回 undefined。
 */
export function resolveBrowsePermission(
  currentPath: string | null | undefined,
  sharedRoots: readonly SharedRootEntry[],
): 'readonly' | 'download' | undefined {
  if (!currentPath) return undefined;
  const target = normalizeForMatch(currentPath);
  let matched = false;
  for (const root of sharedRoots) {
    if (!root.path) continue;
    if (!isWithinNormalized(target, normalizeForMatch(root.path))) continue;
    if (root.permission === 'download') return 'download';
    if (root.permission) matched = true;
  }
  return matched ? 'readonly' : undefined;
}

/**
 * 文件是否可下载（单入口实现，供未预计算前缀的调用方使用）：
 * 优先信任条目自带的 Host 权限，其次按根白名单推算，无法判定时 fail-closed。
 */
export function canDownloadFile(
  entry: Pick<FileEntry, 'path' | 'type' | 'permission'>,
  sharedRoots: readonly SharedRootEntry[],
): boolean {
  return canDownloadFileWithPrefixes(
    entry,
    buildDownloadRootPrefixes(sharedRoots),
    sharedRoots.length > 0,
  );
}
