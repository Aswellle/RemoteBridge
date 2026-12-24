// @vitest-environment happy-dom
/**
 * 文件列表（Web FileList）语义结构与行交互测试。
 *
 * 覆盖 RB-UX-006 验收判据：
 * - 列表语义容器只包裹文件/目录条目，工具栏、表头与分页在外层；
 * - 每个条目使用原生 li（listitem）；
 * - 目录打开、文件预览与勾选路径仍可操作，勾选不会触发行点击。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import FileList from '@/components/FileList';
import type { FileEntry } from '@remotebridge/shared';

function makeEntry(overrides: Partial<FileEntry> & Pick<FileEntry, 'name' | 'path' | 'type'>): FileEntry {
  return {
    size: 0,
    modifiedAt: Date.now(),
    extension: '',
    isPreviewable: false,
    ...overrides,
  };
}

const ENTRIES: FileEntry[] = [
  makeEntry({ name: 'docs', path: '/docs', type: 'dir' }),
  makeEntry({
    name: 'report.pdf',
    path: '/docs/report.pdf',
    type: 'file',
    size: 2048,
    extension: 'pdf',
    isPreviewable: true,
  }),
  makeEntry({
    name: 'notes.txt',
    path: '/docs/notes.txt',
    type: 'file',
    size: 12,
    extension: 'txt',
    isPreviewable: true,
  }),
];

describe('FileList', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
  });

  async function renderList(props: Partial<ComponentProps<typeof FileList>> = {}) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(
        <FileList
          entries={ENTRIES}
          onDirClick={vi.fn()}
          onFileClick={vi.fn()}
          {...props}
        />,
      );
    });
  }

  it('列表面板只把文件/目录条目放进列表语义容器', async () => {
    // 超过单页 100 条以渲染分页控件
    const many = Array.from({ length: 205 }, (_, i) =>
      makeEntry({ name: `file-${i}.txt`, path: `/file-${i}.txt`, type: 'file', extension: 'txt' }),
    );
    await renderList({ entries: many });

    const lists = document.querySelectorAll('ul, [role="list"]');
    expect(lists.length).toBe(1);
    const list = lists[0] as HTMLElement;
    expect(list.tagName).toBe('UL');

    const items = Array.from(list.children);
    expect(items.length).toBe(100);
    expect(items.every((item) => item.tagName === 'LI')).toBe(true);
    expect(items[0].textContent).toContain('file-0.txt');
    expect(items[99].textContent).toContain('file-99.txt');
    expect(document.body.textContent).toContain('共 205 项 · 第 1/3 页');

    // 工具栏、列头与分页都不得位于列表容器内
    const search = document.querySelector('input[aria-label="搜索当前目录"]');
    const typeFilter = document.querySelector('select[aria-label="按类型筛选"]');
    const sortSelect = document.querySelector('select[aria-label="排序方式"]');
    const nextPage = document.querySelector('button[aria-label="下一页"]');
    expect(search).not.toBeNull();
    expect(typeFilter).not.toBeNull();
    expect(sortSelect).not.toBeNull();
    expect(nextPage).not.toBeNull();
    for (const el of [search, typeFilter, sortSelect, nextPage]) {
      expect(list.contains(el as Node)).toBe(false);
    }

    // 列头是纯视觉提示，不进入无障碍树（装饰性图标同样 aria-hidden，需按文本定位列头）
    const header = Array.from(document.querySelectorAll('[aria-hidden="true"]')).find((el) =>
      el.textContent?.includes('名称'),
    );
    expect(header?.textContent).toContain('名称');
    expect(list.contains(header as Node)).toBe(false);

    // 除列表项外不存在其他 listitem 角色
    const listItemsOutsideList = Array.from(document.querySelectorAll('[role="listitem"]'));
    expect(listItemsOutsideList.length).toBe(0);
  });

  it('翻页更新条目，首末页按钮禁用时焦点移到仍可用的按钮', async () => {
    const many = Array.from({ length: 205 }, (_, i) =>
      makeEntry({ name: `file-${String(i).padStart(3, '0')}.txt`, path: `/file-${i}.txt`, type: 'file', extension: 'txt' }),
    );
    await renderList({ entries: many });

    const prev = () => document.querySelector('button[aria-label="上一页"]') as HTMLButtonElement;
    const next = () => document.querySelector('button[aria-label="下一页"]') as HTMLButtonElement;
    const firstRowName = () => document.querySelector('ul > li button')?.textContent;

    expect(firstRowName()).toBe('file-000.txt');
    expect(prev().disabled).toBe(true);

    next().focus();
    await act(async () => {
      next().click();
    });
    expect(firstRowName()).toBe('file-100.txt');
    // 还有第 3 页时下一页按钮保持可用且焦点不移走
    expect(next().disabled).toBe(false);
    expect(document.activeElement).toBe(next());

    await act(async () => {
      next().click();
    });
    expect(document.body.textContent).toContain('第 3/3 页');
    // 到达末页后下一页按钮禁用，焦点移到仍可用的上一页按钮而不是掉回 body
    expect(next().disabled).toBe(true);
    expect(document.activeElement).toBe(prev());

    await act(async () => {
      prev().click();
    });
    expect(firstRowName()).toBe('file-100.txt');
    await act(async () => {
      prev().click();
    });
    expect(firstRowName()).toBe('file-000.txt');
    expect(prev().disabled).toBe(true);
    expect(document.activeElement).toBe(next());
  });

  it('目录打开、文件预览与勾选互不干扰', async () => {
    const onDirClick = vi.fn();
    const onFileClick = vi.fn();
    const onBulkDownload = vi.fn();
    await renderList({ onDirClick, onFileClick, onBulkDownload });

    const list = document.querySelector('ul') as HTMLUListElement;
    const findItem = (name: string) =>
      Array.from(list.children).find((li) => li.textContent?.includes(name)) as HTMLElement;
    const dirItem = findItem('docs');
    const fileItem = findItem('report.pdf');
    const secondFileItem = findItem('notes.txt');

    // 目录名与文件名都是原生按钮，可通过键盘聚焦激活
    const dirButton = dirItem.querySelector('button') as HTMLButtonElement;
    const fileButton = fileItem.querySelector('button') as HTMLButtonElement;
    expect(dirButton.type).toBe('button');
    expect(fileButton.type).toBe('button');
    expect(dirButton.textContent).toBe('docs');
    expect(fileButton.textContent).toBe('report.pdf');

    await act(async () => {
      dirButton.click();
    });
    expect(onDirClick).toHaveBeenCalledWith('/docs');
    expect(onFileClick).not.toHaveBeenCalled();

    await act(async () => {
      fileButton.click();
    });
    expect(onFileClick).toHaveBeenCalledWith(ENTRIES[1]);

    // 点击复选框只切换选择，不触发行点击（预览）
    const checkbox = fileItem.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox.getAttribute('aria-label')).toBe('选择 report.pdf');
    onFileClick.mockClear();
    await act(async () => {
      checkbox.click();
    });
    expect(checkbox.checked).toBe(true);
    expect(onFileClick).not.toHaveBeenCalled();

    // 选中后可批量下载，点击下载按钮只触发批量回调
    const downloadButton = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('下载选中'),
    ) as HTMLButtonElement;
    expect(downloadButton.disabled).toBe(false);
    expect(downloadButton.textContent).toContain('1');
    await act(async () => {
      downloadButton.click();
    });
    expect(onBulkDownload).toHaveBeenCalledWith([ENTRIES[1]]);
    expect(onFileClick).not.toHaveBeenCalled();

    // 取消勾选第二个文件不应触发行点击
    const secondCheckbox = secondFileItem.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => {
      secondCheckbox.click();
    });
    await act(async () => {
      secondCheckbox.click();
    });
    expect(onFileClick).not.toHaveBeenCalled();
  });

  it('行内下载按钮只触发下载回调，不打开文件', async () => {
    const onFileClick = vi.fn();
    const onDownload = vi.fn();
    await renderList({ onFileClick, onDownload });

    const findRow = (name: string) =>
      Array.from(document.querySelectorAll('ul > li')).find((li) => li.textContent?.includes(name)) as HTMLElement;

    const pdfDownload = findRow('report.pdf').querySelector('button[aria-label="下载 report.pdf"]') as HTMLButtonElement;
    expect(pdfDownload).not.toBeNull();
    expect(pdfDownload.title).toBe('下载 report.pdf');

    await act(async () => {
      pdfDownload.click();
    });
    expect(onDownload).toHaveBeenCalledWith(ENTRIES[1]);
    expect(onFileClick).not.toHaveBeenCalled();
  });

  it('目录、只读条目与未提供回调时不渲染行内下载按钮', async () => {
    // 白名单根列表：docs 为只读目录，notes.txt 为只读文件，report.pdf 可下载
    const rootEntries: FileEntry[] = [
      makeEntry({ name: 'docs', path: '/docs', type: 'dir', permission: 'readonly' }),
      makeEntry({ name: 'notes.txt', path: '/docs/notes.txt', type: 'file', permission: 'readonly' }),
      makeEntry({ name: 'report.pdf', path: '/docs/report.pdf', type: 'file', permission: 'download' }),
    ];
    const onDownload = vi.fn();
    await renderList({ entries: rootEntries, onDownload, isRootView: true });

    expect(document.querySelector('button[aria-label="下载 docs"]')).toBeNull();
    expect(document.querySelector('button[aria-label="下载 notes.txt"]')).toBeNull();
    expect(document.querySelector('button[aria-label="下载 report.pdf"]')).not.toBeNull();

    // 未传 onDownload 时整列都不出现下载按钮
    await act(async () => {
      root?.unmount();
    });
    root = null;
    host?.remove();
    host = null;
    await renderList({ entries: ENTRIES });
    expect(document.querySelector('[aria-label^="下载 "]')).toBeNull();
  });

  it('点击行空白区域仍可打开文件或目录', async () => {
    const onDirClick = vi.fn();
    const onFileClick = vi.fn();
    await renderList({ onDirClick, onFileClick });

    const list = document.querySelector('ul') as HTMLUListElement;
    const findItem = (name: string) =>
      Array.from(list.children).find((li) => li.textContent?.includes(name)) as HTMLElement;
    const dirItem = findItem('docs');
    const fileItem = findItem('report.pdf');
    const dirRow = dirItem.firstElementChild as HTMLElement;
    const fileRow = fileItem.firstElementChild as HTMLElement;

    await act(async () => {
      dirRow.click();
    });
    expect(onDirClick).toHaveBeenCalledWith('/docs');

    await act(async () => {
      fileRow.click();
    });
    expect(onFileClick).toHaveBeenCalledWith(ENTRIES[1]);
  });

  it('子目录权限按 sharedRoots 推算：只读目录隐藏下载和勾选，根白名单为空显示专属空态', async () => {
    const roots = [
      { path: '/docs', type: 'dir' as const, permission: 'readonly' as const },
      { path: '/media', type: 'dir' as const, permission: 'download' as const },
    ];
    await renderList({ sharedRoots: roots, onDownload: vi.fn(), onBulkDownload: vi.fn() });

    // docs 根目录下的文件均不可下载也不可勾选；只有文件类型为 file 才涉及
    expect(document.querySelector('button[aria-label="下载 report.pdf"]')).toBeNull();
    expect(document.querySelector('input[aria-label="选择 report.pdf"]')).toBeNull();
    expect(document.body.textContent).toContain('只读目录 · 仅支持在线预览');
    expect(document.body.textContent).not.toContain('下载选中');

    // 切换到可下载根下的子目录：下载入口恢复
    await act(async () => {
      root?.unmount();
    });
    host?.remove();
    await renderList({
      entries: [
        makeEntry({ name: 'clip.mp4', path: '/media/clip.mp4', type: 'file', extension: 'mp4' }),
      ],
      sharedRoots: roots,
      onDownload: vi.fn(),
      onBulkDownload: vi.fn(),
    });
    expect(document.querySelector('button[aria-label="下载 clip.mp4"]')).not.toBeNull();
    expect(document.querySelector('input[aria-label="选择 clip.mp4"]')).not.toBeNull();

    // 根列表白名单为空时不误导用户往共享目录里加文件，而是提示主机未配置共享目录
    const onRefreshRoots = vi.fn();
    await act(async () => { root?.unmount(); });
    host?.remove();
    await renderList({ entries: [], isRootView: true, onRefreshRoots });
    expect(document.body.textContent).toContain('主机尚未配置共享目录');
    expect(document.body.textContent).not.toContain('此目录为空');
    await act(async () => {
      Array.from(document.querySelectorAll('button')).find((b) => b.textContent === '刷新共享目录')!.click();
    });
    expect(onRefreshRoots).toHaveBeenCalledTimes(1);

    // 普通目录空态保持原文案
    await act(async () => { root?.unmount(); });
    host?.remove();
    await renderList({ entries: [], isRootView: false });
    expect(document.body.textContent).toContain('此目录为空');
  });
});
