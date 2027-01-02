import { describe, expect, it } from 'vitest';
import {
  SYSTEM_BLOCKED_DIRS,
  getBlockedDirsForPlatform,
  getWindowsBlockedDirs,
  isLoopbackHostname,
  isSystemProtectedPath,
} from '../src';

describe('system-paths 共享路径黑名单', () => {
  it('回环主机名仅接受 127.0.0.1 / localhost / ::1', () => {
    expect(isLoopbackHostname('127.0.0.1')).toBe(true);
    expect(isLoopbackHostname('localhost')).toBe(true);
    expect(isLoopbackHostname('LOCALHOST')).toBe(true);
    expect(isLoopbackHostname('[::1]')).toBe(true);
    expect(isLoopbackHostname('::1')).toBe(true);
    expect(isLoopbackHostname('127.0.0.2')).toBe(false);
    expect(isLoopbackHostname('127.1.2.3')).toBe(false);
    expect(isLoopbackHostname('192.168.1.5')).toBe(false);
  });

  it('Windows 静态黑名单覆盖所有系统保护目录并按大小写/分隔符归一', () => {
    expect(isSystemProtectedPath('C:\\Windows')).toBe(true);
    expect(isSystemProtectedPath('c:/windows/system32/drivers')).toBe(true);
    expect(isSystemProtectedPath('C:\\Program Files (x86)\\App')).toBe(true);
    expect(isSystemProtectedPath('C:\\ProgramData\\x')).toBe(true);
    expect(isSystemProtectedPath('C:\\Windows2')).toBe(false);
    // 尾部反斜杠按线性扫描裁剪，不依赖带回溯的 /\\+$/
    expect(isSystemProtectedPath('C:\\Windows\\\\\\')).toBe(true);
    expect(isSystemProtectedPath('D:\\data\\\\', 'win32')).toBe(false);
    expect(isSystemProtectedPath('D:\\data', 'win32')).toBe(false);
    expect(isSystemProtectedPath('/etc', 'win32')).toBe(false);
  });

  it('POSIX 黑名单按平台生效，修复此前 / 被替换为 \\ 导致的死代码', () => {
    for (const dir of ['/etc', '/etc/ssh', '/usr/local', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/sys', '/proc', '/root', '/dev']) {
      expect(isSystemProtectedPath(dir, 'linux')).toBe(true);
    }
    expect(isSystemProtectedPath('/System/Library', 'darwin')).toBe(true);
    expect(isSystemProtectedPath('/private/tmp', 'darwin')).toBe(true);
    expect(isSystemProtectedPath('/Library/Application Support', 'darwin')).toBe(true);
    expect(isSystemProtectedPath('/private/tmp', 'linux')).toBe(false);
    expect(isSystemProtectedPath('/home/user/files', 'linux')).toBe(false);
    expect(isSystemProtectedPath('/etcetera', 'linux')).toBe(false);
    // 未指定平台时同时覆盖 Windows 与 POSIX 静态黑名单
    expect(isSystemProtectedPath('/etc')).toBe(true);
    expect(isSystemProtectedPath('C:\\Windows')).toBe(true);
    expect(isSystemProtectedPath('relative/dir')).toBe(false);
  });

  it('Windows 运行时额外加入 APPDATA / LOCALAPPDATA', () => {
    const dirs = getWindowsBlockedDirs({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' });
    expect(dirs).toEqual(expect.arrayContaining(['C:\\Users\\u\\AppData\\Roaming', 'C:\\Users\\u\\AppData\\Local']));
    expect(dirs).toHaveLength(SYSTEM_BLOCKED_DIRS.win32.length + 2);
    expect(getBlockedDirsForPlatform('linux')).toEqual(SYSTEM_BLOCKED_DIRS.linux);
  });
});
