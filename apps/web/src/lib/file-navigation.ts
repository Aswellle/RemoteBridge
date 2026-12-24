import { isPathWithinRoot, type SharedRootEntry } from './file-permission';

export interface BreadcrumbSegment {
  name: string;
  path: string;
}

function stripTrailingSep(p: string): string {
  let v = p;
  const minLen = /^[a-zA-Z]:[\\/]?$/.test(v) ? 3 : v.startsWith('/') ? 1 : 0;
  while (v.length > minLen && /[\\/]$/.test(v)) v = v.slice(0, -1);
  return v;
}

function displayNameForRoot(root: SharedRootEntry): string {
  if (root.name) return root.name;
  const clean = stripTrailingSep(root.path);
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || root.path;
}

/**
 * 查找覆盖 `currentPath` 的最具体（最长路径）共享根目录。
 * 只在这些白名单根内部构建面包屑与上级跳转，绝不凭空生成盘符根 `D:\` 或 POSIX `/`
 * 按钮——它们通常不在 Host 白名单内，点击必然收到 NOT_IN_WHITELIST。
 */
export function findOwningRoot(
  currentPath: string | null | undefined,
  sharedRoots: readonly SharedRootEntry[],
): SharedRootEntry | null {
  if (!currentPath) return null;
  let best: { root: SharedRootEntry; len: number } | null = null;
  for (const root of sharedRoots) {
    if (!root.path || !isPathWithinRoot(currentPath, root.path)) continue;
    const len = stripTrailingSep(root.path).length;
    if (!best || len > best.len) best = { root, len };
  }
  return best?.root ?? null;
}

/**
 * 构建从所属共享根到当前目录的面包屑片段（不含「共享目录」总入口，由页面自行前置）。
 */
export function buildBreadcrumbs(
  currentPath: string | null | undefined,
  sharedRoots: readonly SharedRootEntry[],
): BreadcrumbSegment[] {
  if (!currentPath) return [];
  const root = findOwningRoot(currentPath, sharedRoots);
  const target = stripTrailingSep(currentPath);

  if (!root) {
    // 根白名单尚未到达：只展示当前目录名本身，不拼接任何未授权的上级根路径
    const parts = target.split(/[\\/]/).filter(Boolean);
    const leaf = parts[parts.length - 1] || currentPath;
    return [{ name: leaf, path: target }];
  }

  const rootBase = stripTrailingSep(root.path);
  const isWindows = rootBase.includes('\\') || /^[a-zA-Z]:/i.test(rootBase);
  const sep = isWindows ? '\\' : '/';
  const rootNorm = rootBase.toLowerCase();
  const targetNorm = isWindows ? target.toLowerCase() : target;

  const segments: BreadcrumbSegment[] = [{ name: displayNameForRoot(root), path: root.path }];
  if (targetNorm === rootNorm) return segments;

  const rel = target.slice(Math.min(rootBase.length, target.length)).replace(/^[\\/]+/, '');
  let acc = rootBase;
  for (const seg of rel.split(/[\\/]/).filter(Boolean)) {
    acc = `${acc.replace(/[\\/]+$/, '')}${sep}${seg}`;
    segments.push({ name: seg, path: acc });
  }
  return segments;
}

/**
 * 返回上级目录路径；已在所属共享根（或更上方无权限区域）时返回 null。
 */
export function resolveParentPath(
  currentPath: string | null | undefined,
  sharedRoots: readonly SharedRootEntry[],
): string | null {
  if (!currentPath) return null;
  const root = findOwningRoot(currentPath, sharedRoots);
  if (!root) return null;

  const rootBase = stripTrailingSep(root.path);
  const target = stripTrailingSep(currentPath);
  if (target.toLowerCase() === rootBase.toLowerCase() || !isPathWithinRoot(target, rootBase)) {
    return null;
  }

  const lastSep = Math.max(target.lastIndexOf('/'), target.lastIndexOf('\\'));
  if (lastSep < 0) return null;
  let parent = target.slice(0, lastSep);
  // Windows 盘符根保留反斜杠（如 D:\ ），POSIX 根保留 /
  if (/^[a-zA-Z]:$/.test(parent)) parent = `${parent}\\`;
  else if (!parent) parent = '/';

  if (!isPathWithinRoot(parent, rootBase)) return null;
  return parent;
}
