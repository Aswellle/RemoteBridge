// 目录快捷入口：收藏与最近访问按 Host 隔离，存 localStorage。
// 只保存路径/显示名/时间，不保存文件内容或凭据。

export interface DirectoryShortcut {
  path: string;
  name: string;
  hostId: string;
  lastUsed: number;
}

export const MAX_FAVORITES = 20;
export const MAX_RECENT = 10;
const FAVORITES_KEY = 'rb-favorite-dirs';
const RECENT_KEY = 'rb-recent-dirs';

function readAll(key: string): DirectoryShortcut[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is DirectoryShortcut =>
      item && typeof item.path === 'string' && typeof item.hostId === 'string'
      && typeof item.name === 'string' && typeof item.lastUsed === 'number');
  } catch {
    return [];
  }
}

function writeAll(key: string, entries: DirectoryShortcut[]): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(key, JSON.stringify(entries));
  } catch {
    // localStorage 满/被禁用时静默降级
  }
}

export function loadFavorites(hostId: string): DirectoryShortcut[] {
  return readAll(FAVORITES_KEY)
    .filter((item) => item.hostId === hostId)
    .sort((a, b) => b.lastUsed - a.lastUsed)
    .slice(0, MAX_FAVORITES);
}

export function isFavorite(hostId: string, path: string): boolean {
  return readAll(FAVORITES_KEY).some((item) => item.hostId === hostId && item.path === path);
}

export function toggleFavorite(hostId: string, path: string, name: string, now = Date.now()): DirectoryShortcut[] {
  const all = readAll(FAVORITES_KEY);
  const exists = all.some((item) => item.hostId === hostId && item.path === path);
  const next = exists
    ? all.filter((item) => !(item.hostId === hostId && item.path === path))
    : [{ path, name, hostId, lastUsed: now }, ...all];
  const capped = next
    .sort((a, b) => b.lastUsed - a.lastUsed)
    .slice(0, MAX_FAVORITES);
  writeAll(FAVORITES_KEY, capped);
  return capped.filter((item) => item.hostId === hostId);
}

export function loadRecent(hostId: string): DirectoryShortcut[] {
  return readAll(RECENT_KEY)
    .filter((item) => item.hostId === hostId)
    .sort((a, b) => b.lastUsed - a.lastUsed)
    .slice(0, MAX_RECENT);
}

export function recordRecent(hostId: string, path: string, name: string, now = Date.now()): DirectoryShortcut[] {
  const all = readAll(RECENT_KEY).filter((item) => !(item.hostId === hostId && item.path === path));
  const next = [{ path, name, hostId, lastUsed: now }, ...all]
    .sort((a, b) => b.lastUsed - a.lastUsed)
    .slice(0, MAX_RECENT);
  writeAll(RECENT_KEY, next);
  return next.filter((item) => item.hostId === hostId);
}

export function clearShortcutsForHost(hostId: string): void {
  writeAll(FAVORITES_KEY, readAll(FAVORITES_KEY).filter((item) => item.hostId !== hostId));
  writeAll(RECENT_KEY, readAll(RECENT_KEY).filter((item) => item.hostId !== hostId));
}
