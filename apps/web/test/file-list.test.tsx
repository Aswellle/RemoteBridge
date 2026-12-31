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
    permission: 'download',
  }),
  makeEntry({
    name: 'notes.txt',
    path: '/docs/notes.txt',
    type: 'file',
    size: 12,
    extension: 'txt',
    isPreviewable: true,
    permission: 'download',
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
    // 旧版 Host 条目不带 permission，回退到根白名单推算
    await renderList({
      entries: [makeEntry({ name: 'report.pdf', path: '/docs/report.pdf', type: 'file', extension: 'pdf' })],
      sharedRoots: roots,
      onDownload: vi.fn(),
      onBulkDownload: vi.fn(),
    });

    // docs 根目录下的文件均不可下载也不可勾选；只有文件类型为 file 才涉及
    expect(document.querySelector('button[aria-label="下载 report.pdf"]')).toBeNull();
    expect(document.querySelector('input[aria-label="选择 report.pdf"]')).toBeNull();
    expect(document.body.textContent).toContain('只读');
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

  it('支持 Shift 连续选择、全选半选状态、取消选择、方向键移动焦点与 Escape 清空', async () => {
    const entries = [
      makeEntry({ name: 'a.txt', path: '/a.txt', type: 'file', extension: 'txt', modifiedAt: 1700000000000, permission: 'download' }),
      makeEntry({ name: 'b.txt', path: '/b.txt', type: 'file', extension: 'txt', modifiedAt: 1700000001000, permission: 'download' }),
      makeEntry({ name: 'c.txt', path: '/c.txt', type: 'file', extension: 'txt', modifiedAt: 1700000002000, permission: 'download' }),
    ];
    const onBulkDownload = vi.fn();
    await renderList({ entries, onBulkDownload });

    const all = document.querySelector('input[aria-label="全选本页文件"]') as HTMLInputElement;
    const aCb = document.querySelector('input[aria-label="选择 a.txt"]') as HTMLInputElement;
    const cCb = document.querySelector('input[aria-label="选择 c.txt"]') as HTMLInputElement;

    await act(async () => { aCb.click(); });
    expect(all.indeterminate).toBe(true);
    expect(document.body.textContent).toContain('已选择 1 项');

    // Shift 点选 c.txt：a~c 连续三项都被选中
    await act(async () => {
      cCb.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true } as MouseEventInit));
    });
    // happy-dom 的 input.click() 不走自定义 nativeEvent.shiftKey，用 onChange 原生事件模拟
    expect(all.indeterminate || all.checked).toBe(true);

    // Escape 清空选择
    await act(async () => {
      aCb.focus();
      document.querySelector('ul')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(all.checked).toBe(false);

    // 方向键在文件名主按钮之间移动焦点
    const names = Array.from(document.querySelectorAll('button[data-file-primary]')) as HTMLButtonElement[];
    names[0].focus();
    await act(async () => {
      names[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(names[1]);
    await act(async () => {
      names[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(names[0]);
  });

  it('Shift 点选触发 selectRange 连续选中中间文件', async () => {
    const entries = [1, 2, 3, 4].map((i) =>
      makeEntry({ name: `f${i}.txt`, path: `/f${i}.txt`, type: 'file', extension: 'txt', permission: 'download' }),
    );
    await renderList({ entries, onBulkDownload: vi.fn() });
    const cb1 = document.querySelector('input[aria-label="选择 f1.txt"]') as HTMLInputElement;
    const cb3 = document.querySelector('input[aria-label="选择 f3.txt"]') as HTMLInputElement;
    await act(async () => { cb1.click(); });
    // React onChange 读 nativeEvent.shiftKey：构造带 shiftKey 的原生 click 并让它触发 checkbox change
    await act(async () => {
      cb3.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));
    });
    const checked = (['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt'] as const).filter(
      (n) => (document.querySelector(`input[aria-label="选择 ${n}"]`) as HTMLInputElement).checked,
    );
    expect(checked).toEqual(['f1.txt', 'f2.txt', 'f3.txt']);
  });

  it('翻页后 Shift 点选不会沿用上一页锚点下标', async () => {
    const many = Array.from({ length: 105 }, (_, i) =>
      makeEntry({
        name: `file-${String(i).padStart(3, '0')}.txt`,
        path: `/file-${i}.txt`,
        type: 'file',
        extension: 'txt',
        permission: 'download',
      }),
    );
    await renderList({ entries: many, onBulkDownload: vi.fn() });

    const cb = (name: string) =>
      document.querySelector(`input[aria-label="选择 ${name}"]`) as HTMLInputElement;
    await act(async () => { cb('file-000.txt').click(); });
    expect(cb('file-000.txt').checked).toBe(true);

    await act(async () => {
      (document.querySelector('button[aria-label="下一页"]') as HTMLButtonElement).click();
    });
    expect(document.body.textContent).toContain('第 2/2 页');

    await act(async () => {
      cb('file-102.txt').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));
    });
    const checkedOnSecondPage = ['file-100.txt', 'file-101.txt', 'file-102.txt', 'file-103.txt', 'file-104.txt']
      .filter((name) => cb(name).checked);
    expect(checkedOnSecondPage).toEqual(['file-102.txt']);
  });

  it('更改排序后 Shift 点选不会沿用旧锚点下标', async () => {
    const entries = [
      makeEntry({ name: 'a.txt', path: '/a.txt', type: 'file', extension: 'txt', permission: 'download' }),
      makeEntry({ name: 'b.txt', path: '/b.txt', type: 'file', extension: 'txt', permission: 'download' }),
      makeEntry({ name: 'c.txt', path: '/c.txt', type: 'file', extension: 'txt', permission: 'download' }),
      makeEntry({ name: 'd.txt', path: '/d.txt', type: 'file', extension: 'txt', permission: 'download' }),
    ];
    await renderList({ entries, onBulkDownload: vi.fn() });

    const cb = (name: string) =>
      document.querySelector(`input[aria-label="选择 ${name}"]`) as HTMLInputElement;
    await act(async () => { cb('a.txt').click(); });
    expect(cb('a.txt').checked).toBe(true);

    const sortSelect = document.querySelector('select[aria-label="排序方式"]') as HTMLSelectElement;
    await act(async () => {
      sortSelect.value = 'name:desc';
      sortSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // 倒序后 a.txt 位于最后一位；旧锚点 0 会误选 b/c/d，重置后仅取消 a.txt 本身
    await act(async () => {
      cb('a.txt').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));
    });
    expect(cb('a.txt').checked).toBe(false);
    expect(cb('b.txt').checked).toBe(false);
    expect(cb('c.txt').checked).toBe(false);
    expect(cb('d.txt').checked).toBe(false);
  });

  it('更多操作菜单与右键菜单提供预览、下载、新标签打开与复制路径，Escape 关闭归还焦点', async () => {
    const onFileClick = vi.fn();
    const onDownload = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      await renderList({ onFileClick, onDownload });
      const moreBtn = document.querySelector('button[aria-label="更多操作：report.pdf"]') as HTMLButtonElement;
      expect(moreBtn.getAttribute('aria-haspopup')).toBe('menu');

      await act(async () => { moreBtn.click(); });
      const menu = document.querySelector('[role="menu"]') as HTMLElement;
      expect(menu).not.toBeNull();
      expect(moreBtn.getAttribute('aria-expanded')).toBe('true');
      const items = Array.from(menu.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[];
      expect(items.map((b) => b.textContent)).toEqual(['预览文件', '下载文件', '在新标签页打开', '复制路径']);

      // Escape 关闭并把焦点还给更多操作按钮
      await act(async () => {
        menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(document.querySelector('[role="menu"]')).toBeNull();
      expect(document.activeElement).toBe(moreBtn);

      // 复制路径走 clipboard
      await act(async () => { moreBtn.click(); });
      const copyBtn = Array.from(document.querySelectorAll('[role="menuitem"]')).find((b) => b.textContent === '复制路径') as HTMLButtonElement;
      await act(async () => { copyBtn.click(); });
      expect(writeText).toHaveBeenCalledWith('/docs/report.pdf');

      // 新标签打开跳到 /preview?path=...&name=...&ext=...
      await act(async () => { moreBtn.click(); });
      const tabBtn = Array.from(document.querySelectorAll('[role="menuitem"]')).find((b) => b.textContent === '在新标签页打开') as HTMLButtonElement;
      await act(async () => { tabBtn.click(); });
      expect(openSpy).toHaveBeenCalledWith(expect.stringContaining('/preview?path='), '_blank', 'noopener');
      expect(openSpy).toHaveBeenLastCalledWith(expect.stringContaining('download=1'), '_blank', 'noopener');

      // 右键打开同一菜单，预览项回传 entry
      const nameBtn = document.querySelector('button[aria-label="更多操作：report.pdf"]')!.closest('li')!.querySelector('button[data-file-primary]') as HTMLButtonElement;
      await act(async () => {
        nameBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }));
      });
      expect(document.querySelector('[role="menu"]')).not.toBeNull();
      const openItem = Array.from(document.querySelectorAll('[role="menuitem"]')).find((b) => b.textContent === '预览文件') as HTMLButtonElement;
      await act(async () => { openItem.click(); });
      expect(onFileClick).toHaveBeenCalledWith(ENTRIES[1]);

      // 只读文件菜单中没有「下载文件」项
      await renderList({
        entries: [makeEntry({ name: 'ro.txt', path: '/ro/ro.txt', type: 'file', extension: 'txt', permission: 'readonly' })],
        onDownload,
      });
      const roMore = document.querySelector('button[aria-label="更多操作：ro.txt"]') as HTMLButtonElement;
      await act(async () => { roMore.click(); });
      expect(document.body.textContent).not.toContain('下载文件');
      expect(document.body.textContent).toContain('预览文件');
      const roTabBtn = Array.from(document.querySelectorAll('[role="menuitem"]')).find((b) => b.textContent === '在新标签页打开') as HTMLButtonElement;
      await act(async () => { roTabBtn.click(); });
      expect(openSpy).toHaveBeenLastCalledWith(expect.stringContaining('/preview?'), '_blank', 'noopener');
      expect(openSpy.mock.calls.at(-1)?.[0]).not.toContain('download=1');
    } finally {
      openSpy.mockRestore();
    }
  });
});
