/**
 * 浏览器安全的系统目录黑名单与路径校验纯函数（不依赖 Node 的 path/fs）。
 *
 * `security.ts`（主进程/服务端路径校验）与桌面端设置页内联校验共用这一份黑名单，
 * 避免渲染层提示与主进程权威校验口径漂移。Windows 的 APPDATA/LOCALAPPDATA 与
 * 符号链接真实路径仍由主进程 `isSystemDirectory` 在真实文件系统上权威校验。
 */

export type ProtectedPathPlatform = 'win32' | 'darwin' | 'linux';

// ===== 系统保护目录黑名单 =====
// 绝对禁止远程访问的系统目录
export const SYSTEM_BLOCKED_DIRS: Record<string, string[]> = {
  win32: [
    'C:\\Windows',
    'C:\\Windows\\System32',
    'C:\\Program Files',
    'C:\\Program Files (x86)',
    'C:\\ProgramData',
    // 注意: %APPDATA% 和 %LOCALAPPDATA% 需要在运行时解析
  ],
  darwin: [
    '/System',
    '/Library',
    '/usr',
    '/etc',
    '/bin',
    '/sbin',
    '/private',
    '/var',
  ],
  linux: [
    '/etc',
    '/bin',
    '/sbin',
    '/usr',
    '/lib',
    '/lib64',
    '/boot',
    '/sys',
    '/proc',
    '/root',
    '/dev',
  ],
};

// ===== Windows 特殊目录解析 =====
// 返回新数组，避免重复调用污染 SYSTEM_BLOCKED_DIRS.win32 本身
export function getWindowsBlockedDirs(
  env: Record<string, string | undefined> = typeof process !== 'undefined' && process.env ? process.env : {},
): string[] {
  const dirs = [...SYSTEM_BLOCKED_DIRS.win32];
  const appData = env.APPDATA;
  const localAppData = env.LOCALAPPDATA;

  if (appData) dirs.push(appData);
  if (localAppData) dirs.push(localAppData);

  return dirs;
}

// ===== 按平台获取系统黑名单目录 =====
export function getBlockedDirsForPlatform(
  platform: ProtectedPathPlatform,
  env?: Record<string, string | undefined>,
): string[] {
  return platform === 'win32' ? getWindowsBlockedDirs(env) : SYSTEM_BLOCKED_DIRS[platform] || [];
}

const WINDOWS_DRIVE_PATH = /^[a-zA-Z]:/;

function normalizeWindowsPathForCompare(inputPath: string): string {
  let value = inputPath.trim().replace(/\//g, '\\').toLowerCase();
  // 从尾部逐个扫描反斜杠，不用 /\\+$/：正则回溯在长串反斜杠上是多项式复杂度
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x5c) end--;
  if (end < value.length) value = value.slice(0, end);
  if (/^[a-z]:$/.test(value)) value += '\\';
  return value;
}

function normalizePosixPathForCompare(inputPath: string): string {
  let value = inputPath.trim();
  while (value.length > 1 && value.endsWith('/')) value = value.slice(0, -1);
  return value;
}

/**
 * 纯字符串判定路径是否为系统保护目录或其子目录（不访问文件系统）。
 * - 传入 platform 时只按该平台黑名单判定（与主进程一致）；不传时同时覆盖 Windows 与 POSIX 静态黑名单。
 * - Windows 路径按大小写不敏感与反斜杠归一；POSIX 路径按 `/` 归一且大小写敏感。
 */
export function isSystemProtectedPath(inputPath: string, platform?: ProtectedPathPlatform): boolean {
  const trimmed = inputPath.trim();
  if (!trimmed) return false;

  if (WINDOWS_DRIVE_PATH.test(trimmed) || trimmed.startsWith('\\\\')) {
    if (platform && platform !== 'win32') return false;
    const target = normalizeWindowsPathForCompare(trimmed);
    return SYSTEM_BLOCKED_DIRS.win32.some((dir) => {
      const blocked = normalizeWindowsPathForCompare(dir);
      return target === blocked || target.startsWith(blocked + '\\');
    });
  }

  if (trimmed.startsWith('/')) {
    if (platform === 'win32') return false;
    const target = normalizePosixPathForCompare(trimmed);
    const blockedDirs = platform
      ? SYSTEM_BLOCKED_DIRS[platform]
      : [...SYSTEM_BLOCKED_DIRS.darwin, ...SYSTEM_BLOCKED_DIRS.linux];
    return blockedDirs.some((dir) => target === dir || target.startsWith(dir + '/'));
  }

  return false;
}
