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
