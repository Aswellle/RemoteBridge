import { describe, expect, it } from 'vitest';
import { buildBreadcrumbs, findOwningRoot, resolveParentPath } from '@/lib/file-navigation';

const ROOTS = [
  { name: '文档资料', path: '/home/ubuntu/Documents', type: 'dir' as const, permission: 'readonly' as const },
  { name: '共享盘 D', path: 'D:\\Shared', type: 'dir' as const, permission: 'download' as const },
];

describe('file-navigation 空间导航', () => {
  it('面包屑从所属白名单根开始，不生成不在白名单内的盘符根或系统根', () => {
    const posix = buildBreadcrumbs('/home/ubuntu/Documents/work/report', ROOTS);
    expect(posix).toEqual([
      { name: '文档资料', path: '/home/ubuntu/Documents' },
      { name: 'work', path: '/home/ubuntu/Documents/work' },
      { name: 'report', path: '/home/ubuntu/Documents/work/report' },
    ]);

    const win = buildBreadcrumbs('D:\\Shared\\sub\\deep', ROOTS);
    expect(win).toEqual([
      { name: '共享盘 D', path: 'D:\\Shared' },
      { name: 'sub', path: 'D:\\Shared\\sub' },
      { name: 'deep', path: 'D:\\Shared\\sub\\deep' },
    ]);

    // 绝不包含 C:\、D:\、/ 这种非白名单根片段
    for (const seg of [...posix, ...win]) {
      expect(seg.path).not.toBe('/');
      expect(seg.path).not.toBe('D:\\');
    }

    // 白名单尚未加载：只给当前目录名本身，不给伪造上级路径
    expect(buildBreadcrumbs('D:\\Shared\\sub', [])).toEqual([
      { name: 'sub', path: 'D:\\Shared\\sub' },
    ]);
  });

  it('上级目录解析不会越过所属共享根', () => {
    expect(resolveParentPath('/home/ubuntu/Documents/work', ROOTS)).toBe('/home/ubuntu/Documents');
    expect(resolveParentPath('/home/ubuntu/Documents', ROOTS)).toBeNull();
    expect(resolveParentPath('D:\\Shared\\sub', ROOTS)).toBe('D:\\Shared');
    expect(resolveParentPath('D:\\Shared', ROOTS)).toBeNull();
    expect(resolveParentPath(null, ROOTS)).toBeNull();
  });

  it('嵌套白名单时以最近（最长路径）的共享根作为导航根', () => {
    const nested = [
      { path: '/data', name: 'data', type: 'dir' as const, permission: 'readonly' as const },
      { path: '/data/projects', name: 'projects', type: 'dir' as const, permission: 'download' as const },
    ];
    expect(findOwningRoot('/data/projects/a/b', nested)?.path).toBe('/data/projects');
    expect(resolveParentPath('/data/projects', nested)).toBeNull();
    expect(resolveParentPath('/data/projects/a', nested)).toBe('/data/projects');
  });
});
