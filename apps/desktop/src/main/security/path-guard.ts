import path from 'path';
import os from 'os';
import { realpathSync, fstatSync } from 'fs';
import { readlink } from 'fs/promises';
import { getBlockedDirsForPlatform } from '@remotebridge/shared';
import type { PathValidationResult } from '@remotebridge/shared';
import log from '../logger';


// ===== 允许目录接口 =====
interface AllowedDirectory {
  id: number;
  path: string;
  label?: string;
  permission: 'readonly' | 'download';
  recursive: boolean;
  is_active: boolean;
}

/**
 * 取真实路径：优先 realpathSync.native。
 * Windows 上普通 realpathSync 不会展开 8.3 短名（如 PROGRA~1），
 * 也无法完全统一大小写，导致黑名单/白名单比较可被短名绕过；
 * native 版本走系统 API，返回规范长路径与真实大小写。
 */
function canonicalRealpath(target: string): string {
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(target) : realpathSync(target);
  } catch {
    return target; // 路径尚不存在等场景保持 resolve 后的结果
  }
}

// ===== 路径安全守卫 =====
 export function validatePath(
   requestedPath: string,
   allowedDirs: AllowedDirectory[]
 ): PathValidationResult {
   try {
     // 步骤 1: path.resolve() 规范化，防止 ../ 攻击
     const resolved = path.resolve(requestedPath);
 
    // Step 1.5: resolve symlinks to prevent escape via symlinks
    const realResolved = canonicalRealpath(resolved);

     // 步骤 2: 检查系统黑名单（优先于白名单），使用真实路径防止符号链接逃逸
     const platform = os.platform() as 'win32' | 'darwin' | 'linux';
     const blocked = getBlockedDirsForPlatform(platform);
 
     const isSystemBlocked = blocked.some(blockedDir => {
       // 大小写不敏感归一：黑名单配置/用户输入的大小写差异（Windows）不能
       // 成为绕过黑名单的缝隙（realpathSync 只对已存在路径回写真实大小写）
       const normalizedReal = normalizePathForComparison(realResolved);
       const normalizedBlocked = normalizePathForComparison(blockedDir);
       return normalizedReal === normalizedBlocked ||
              normalizedReal.startsWith(normalizedBlocked + path.sep);
     });
 
    if (isSystemBlocked) {
      log.warn(`路径安全: 拒绝访问系统保护目录 ${requestedPath} (原因: SYSTEM_PROTECTED, 真实路径: ${realResolved})`);
      return { allowed: false, reason: 'SYSTEM_PROTECTED' };
    }

    // 步骤 3: 检查白名单
    const activeAllowed = allowedDirs
      .filter(d => d.is_active)
       .map(d => d.path);

    if (!isPathInWhitelist(normalizePathForComparison(realResolved), activeAllowed)) {
      log.warn(`路径安全: 拒绝访问不在白名单的路径 ${requestedPath} (原因: NOT_IN_WHITELIST, 真实路径: ${realResolved})`);
      return { allowed: false, reason: 'NOT_IN_WHITELIST' };
    }

    // 步骤 4: 检查递归权限（V2: 最长路径匹配）
    // 找到最长匹配的允许目录，正确处理嵌套目录（如 /home/user 和 /home/user/projects）
    const activeAllowedDirs = allowedDirs.filter(d => d.is_active);
    let longestMatch: AllowedDirectory | null = null;
    let longestMatchLen = 0;

    for (const d of activeAllowedDirs) {
      const normalizedAllowed = normalizePathForComparison(d.path);
      const normalizedReal = normalizePathForComparison(realResolved);
      if (normalizedReal === normalizedAllowed || normalizedReal.startsWith(normalizedAllowed + path.sep)) {
        if (normalizedAllowed.length > longestMatchLen) {
          longestMatch = d;
          longestMatchLen = normalizedAllowed.length;
        }
      }
    }
    if (longestMatch && !longestMatch.recursive) {
      const normalizedAllowed = normalizePathForComparison(longestMatch.path);
      const normalizedReal = normalizePathForComparison(realResolved);
      if (normalizedReal !== normalizedAllowed) {
        log.warn(`路径安全: 拒绝访问非递归目录的子目录 ${requestedPath} (原因: NOT_RECURSIVE, 允许目录: ${longestMatch.path})`);
        return { allowed: false, reason: 'NOT_IN_WHITELIST' };
      }
    }


     return { allowed: true };
   } catch {
     return { allowed: false, reason: 'INVALID_PATH' };
   }
 }

// ===== V2: Windows 路径规范化 =====
/**
 * 规范化路径用于比较。
 * Windows: 转为小写并使用反斜杠，确保大小写不敏感比较。
 * Unix: 保持不变（大小写敏感）。
 */
export function normalizePathForComparison(filePath: string): string {
  if (os.platform() === 'win32') {
    return path.resolve(filePath).toLowerCase().replace(/\//g, '\\');
  }
  return path.resolve(filePath);
}

// ===== 白名单检查 =====
function isPathInWhitelist(resolvedPath: string, allowedDirs: string[]): boolean {
  return allowedDirs.some(allowed => {
    const normalizedAllowed = normalizePathForComparison(allowed);
    return resolvedPath === normalizedAllowed ||
           resolvedPath.startsWith(normalizedAllowed + path.sep);
  });
}

// ===== 检查是否为系统保护目录 =====
 export function isSystemDirectory(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  const realResolved = canonicalRealpath(resolved);

   const platform = os.platform() as 'win32' | 'darwin' | 'linux';
   const blocked = getBlockedDirsForPlatform(platform);

   // 与 validatePath 使用同一套大小写/分隔符归一（Windows 不区分大小写），
   // 防止 C:\WINDOWS、C:\Progra~1 这类写法绕过系统目录判定。
   const normalizedReal = normalizePathForComparison(realResolved);
   return blocked.some(blockedDir => {
     const resolvedBlocked = normalizePathForComparison(blockedDir);
    return normalizedReal === resolvedBlocked ||
           normalizedReal.startsWith(resolvedBlocked + path.sep);
   });
 }

// ===== V2: TOCTOU 加固 =====
/**
 * 句柄级校验能力。
 *
 * - `fd-path`：平台提供 fd → 真实路径的查询（当前仅 Linux 的 /proc/self/fd），
 *   可以在文件已打开后重新校验白名单，关闭 check/use 之间的替换窗口。
 * - `type-only`：Node 未暴露跨平台 fd → 路径 API（Windows/macOS），只能确认
 *   句柄仍指向常规文件/目录；路径授权仍依赖打开前的 validatePath，
 *   不宣称具备完整 TOCTOU 防护。
 */
export type HandleValidationMode = 'fd-path' | 'type-only';

export function getHandleValidationMode(
  platform: NodeJS.Platform = os.platform(),
): HandleValidationMode {
  return platform === 'linux' ? 'fd-path' : 'type-only';
}

/**
 * 验证已打开的文件句柄仍然指向白名单内的路径（TOCTOU 防护）。
 * 必须在 fs.open() 之后、读取/写入之前调用，并继续使用同一个句柄读取，
 * 不要重新按路径打开。
 *
 * - 非常规文件（设备、FIFO 等）一律拒绝。
 * - Linux：通过 /proc/self/fd/<fd> 取真实路径并重新检查白名单；无法读取时 fail-closed。
 * - Windows/macOS：仅校验句柄类型（见 HandleValidationMode）。
 *
 * @param fd - 已打开的文件描述符（来自 fs.open）
 * @param allowedDirs - 当前白名单目录列表
 * @returns true 表示通过当前平台能力校验，false 表示拒绝
 */
export async function validatePathTOCTOU(
  fd: number,
  allowedDirs: AllowedDirectory[],
): Promise<boolean> {
  let stat: ReturnType<typeof fstatSync>;
  try {
    // 使用 fstat 获取已打开文件的真实信息（不受后续 symlink 替换影响）
    stat = fstatSync(fd);
  } catch (err) {
    log.error(`TOCTOU: fstat 校验失败: ${err}`);
    return false;
  }

  // 确保仍然是常规文件（不是被替换为 symlink/device/FIFO）
  if (!stat.isFile() && !stat.isDirectory()) {
    log.warn(`TOCTOU: 文件句柄非常规文件类型 (mode: ${stat.mode})`);
    return false;
  }

  if (getHandleValidationMode() === 'type-only') {
    return true;
  }

  let realFdPath: string;
  try {
    realFdPath = await readlink(`/proc/self/fd/${fd}`);
  } catch (err) {
    // Linux 上无法解析句柄路径时不能放行
    log.error(`TOCTOU: 无法读取文件句柄真实路径: ${err}`);
    return false;
  }

  // 已删除文件会带 " (deleted)" 后缀，必然不在白名单内 → 拒绝
  const resolvedReal = path.resolve(realFdPath);
  const activeAllowed = allowedDirs.filter(d => d.is_active).map(d => d.path);
  if (!isPathInWhitelist(resolvedReal, activeAllowed)) {
    log.warn(`TOCTOU: 文件句柄真实路径不在白名单内 (${resolvedReal})`);
    return false;
  }

  return true;
}

/**
 * 清除路径缓存（用于测试）。
 */
export function clearPathCache(): void {
  // no-op in this implementation; placeholder for future LRU cache
}

