import { describe, expect, it } from 'vitest';
import {
  canDownloadFile,
  isPathWithinRoot,
  resolveBrowsePermission,
} from '@/lib/file-permission';

const ROOTS = [
  { path: '/home/user/public', type: 'dir' as const, permission: 'readonly' as const },
  { path: '/home/user/public/uploads', type: 'dir' as const, permission: 'download' as const },
  { path: '/home/user/docs', type: 'dir' as const, permission: 'download' as const },
  { path: 'D:\\Share\\Readonly', type: 'dir' as const, permission: 'readonly' as const },
  { path: 'D:\\Share', type: 'dir' as const, permission: 'download' as const },
];

describe('file-permission 权限推算', () => {
  it('路径前缀匹配按分隔符边界与平台大小写规则判断', () => {
    expect(isPathWithinRoot('/home/user/public/a.txt', '/home/user/public')).toBe(true);
    expect(isPathWithinRoot('/home/user/publicity/a.txt', '/home/user/public')).toBe(false);
    expect(isPathWithinRoot('/home/user/Public/a.txt', '/home/user/public')).toBe(false);
    expect(isPathWithinRoot('D:\\Share\\Readonly\\sub\\a.txt', 'd:\\share')).toBe(true);
    expect(isPathWithinRoot('d:/share/read/a.txt', 'D:\\Share')).toBe(true);
    expect(isPathWithinRoot('/a/b', 'D:\\a')).toBe(false);
  });

  it('目录有效权限与 Host 下载授权同源：任一可下载根覆盖即为可下载', () => {
    expect(resolveBrowsePermission('/home/user/public/sub', ROOTS)).toBe('readonly');
    expect(resolveBrowsePermission('/home/user/public/uploads', ROOTS)).toBe('download');
    expect(resolveBrowsePermission('/home/user/public/uploads/deep', ROOTS)).toBe('download');
    // 外层可下载根覆盖内层只读根：Host 下载授权允许，目录徽章不再误报只读
    expect(resolveBrowsePermission('D:\\Share\\Readonly\\sub', ROOTS)).toBe('download');
    expect(resolveBrowsePermission(null, ROOTS)).toBeUndefined();
    expect(resolveBrowsePermission('/etc', ROOTS)).toBeUndefined();
  });

  it('下载权限遵循任一可下载根覆盖（与 Host 一致），不受只读条目或嵌套只读根干扰', () => {
    // 嵌套在 readonly 根内的 download 根仍可下载
    expect(canDownloadFile({ path: '/home/user/public/uploads/a.zip', type: 'file' }, ROOTS)).toBe(true);
    // 外层 download 根覆盖内层 readonly 根：Host 按 .find(permission === 'download') 允许下载
    expect(canDownloadFile({ path: 'D:\\Share\\Readonly\\secret.txt', type: 'file' }, ROOTS)).toBe(true);
    // 纯只读目录内的文件不可下载（即使 FileEntry.permission 为 undefined）
    expect(canDownloadFile({ path: '/home/user/public/a.pdf', type: 'file' }, ROOTS)).toBe(false);
    expect(canDownloadFile({ path: '/home/user/docs/a.pdf', type: 'dir' }, ROOTS)).toBe(false);

    // 条目自带 Host 有效权限时优先（覆盖符号链接/嵌套根等 Host 侧判定结果）
    expect(canDownloadFile({ path: '/home/user/public/a.pdf', type: 'file', permission: 'download' }, ROOTS)).toBe(true);
    expect(canDownloadFile({ path: 'D:\\Share\\a.txt', type: 'file', permission: 'readonly' }, ROOTS)).toBe(false);

    // 未携带权限且根白名单为空时 fail-closed，不再默认放行
    expect(canDownloadFile({ path: '/x/a.txt', type: 'file' }, [])).toBe(false);
    expect(canDownloadFile({ path: '/x/a.txt', type: 'file', permission: 'download' }, [])).toBe(true);
    expect(canDownloadFile({ path: '/x/a.txt', type: 'file', permission: 'readonly' }, [])).toBe(false);
  });
});
