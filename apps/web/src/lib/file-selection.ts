/** 批量下载的选择集工具；上限避免一次占用过多 Host 资源句柄 */

export const MAX_BULK_DOWNLOAD = 20;

export function toggleSelected(
  selected: Set<string>,
  path: string,
  limit: number = MAX_BULK_DOWNLOAD,
): Set<string> {
  const next = new Set(selected);
  if (next.has(path)) {
    next.delete(path);
    return next;
  }
  if (next.size >= limit) return next;
  next.add(path);
  return next;
}

/** 全选/取消全选当前可见文件；受上限约束，超出部分不加入 */
export function toggleAllSelected(
  selected: Set<string>,
  paths: string[],
  limit: number = MAX_BULK_DOWNLOAD,
): Set<string> {
  const allSelected = paths.length > 0 && paths.every((path) => selected.has(path));
  if (allSelected) {
    const next = new Set(selected);
    for (const path of paths) next.delete(path);
    return next;
  }

  const next = new Set(selected);
  for (const path of paths) {
    if (next.size >= limit) break;
    next.add(path);
  }
  return next;
}

/**
 * Shift 连续选择：把 orderedPaths 中 fromIndex..toIndex 区间内的项并入已选集合，
 * 保留区间外原有选择，受上限约束（超出上限的部分忽略，不覆盖已选项）。
 */
export function selectRange(
  selected: Set<string>,
  orderedPaths: string[],
  fromIndex: number,
  toIndex: number,
  limit: number = MAX_BULK_DOWNLOAD,
): Set<string> {
  const next = new Set(selected);
  if (orderedPaths.length === 0 || fromIndex < 0 || toIndex < 0) return next;
  const start = Math.max(0, Math.min(fromIndex, toIndex));
  const end = Math.min(orderedPaths.length - 1, Math.max(fromIndex, toIndex));
  for (let i = start; i <= end; i++) {
    if (next.size >= limit) break;
    next.add(orderedPaths[i]);
  }
  return next;
}
