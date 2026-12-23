// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import DocViewer from '@/components/previews/DocViewer';

/**
 * `/preview` 文本类别的窗口化回归测试。
 *
 * `DocViewer` 曾把每一行都渲染成 DOM 节点：20 万行的日志会让标签页卡死
 * 十几秒。现在只渲染视口附近的行（`computeLineWindow`），其余用上下占位
 * 撑出滚动高度——这个测试锁定「DOM 行数不随文件行数增长」以及首屏内容正确。
 */

const LINE_COUNT = 50_000;
const CONTENT = Array.from({ length: LINE_COUNT }, (_, i) => `line-${i}`).join('\n');

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  // DocViewer 从 blob: URL 取字节；happy-dom 没有 fetch，这里直接给回内容
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new TextEncoder().encode(CONTENT).buffer,
    })),
  );
  // 视口高度在 happy-dom 里恒为 0，显式给一个值让窗口计算有意义
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() {
      return 600;
    },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function renderViewer() {
  flushSync(() => {
    root.render(<DocViewer url="blob:fake" fileName="huge.txt" fileExt="txt" />);
  });
  // 等 fetch 的 promise 链跑完
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync(() => {
    root.render(<DocViewer url="blob:fake" fileName="huge.txt" fileExt="txt" />);
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('DocViewer — 大文件窗口化', () => {
  it('renders a bounded number of lines regardless of file size', async () => {
    await renderViewer();

    const rows = container.querySelectorAll('pre code > div');
    expect(rows.length).toBeGreaterThan(0);
    // 600px 视口 / 25.6px 行高 ≈ 24 行 + overscan 40，远小于 5 万行
    expect(rows.length).toBeLessThan(500);
  });

  it('starts the window at the true first line', async () => {
    await renderViewer();

    const pre = container.querySelector('pre');
    expect(pre?.textContent).toContain('line-0');
    expect(pre?.textContent).toContain('line-1');
    // 窗口之外的行不应进入 DOM
    expect(pre?.textContent).not.toContain('line-40000');
  });

  it('shows the full line count in the status bar, not the rendered count', async () => {
    await renderViewer();

    // 状态栏文案是用户判断「文件到底多长」的唯一依据，不能显示窗口内的行数
    expect(container.textContent).toContain(`${LINE_COUNT.toLocaleString()} 行`);
  });
});

describe('DocViewer — 工具栏可访问性', () => {
  async function renderFile(fileName: string, fileExt: string, content: string) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => new TextEncoder().encode(content).buffer,
      })),
    );
    for (let i = 0; i < 2; i++) {
      flushSync(() => {
        root.render(<DocViewer url="blob:fake" fileName={fileName} fileExt={fileExt} />);
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  it('纯文本文件不渲染目录开关', async () => {
    await renderViewer();

    // 纯文本模式没有目录面板，开关必须隐藏，避免出现点击无反应的无效控件
    expect(container.querySelector('button[aria-controls="doc-viewer-toc"]')).toBeNull();
  });

  it('Markdown 有标题时目录开关可折叠目录面板', async () => {
    await renderFile('doc.md', 'md', '# 标题一\n\n正文\n\n## 小节\n\n更多内容');

    const toggle = container.querySelector(
      'button[aria-controls="doc-viewer-toc"]',
    ) as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-label')).toBe('隐藏目录');
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('#doc-viewer-toc')).not.toBeNull();

    flushSync(() => toggle!.click());
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.getAttribute('aria-label')).toBe('显示目录');
    expect(container.querySelector('#doc-viewer-toc')).toBeNull();
  });

  it('搜索输入框与上一个/下一个按钮有可访问名称', async () => {
    await renderViewer();

    const searchButton = [...container.querySelectorAll('button')].find(
      (b) => b.getAttribute('title') === '搜索',
    );
    expect(searchButton).toBeTruthy();
    flushSync(() => searchButton!.click());

    expect(container.querySelector('input[aria-label="搜索文档内容"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="上一个匹配"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="下一个匹配"]')).not.toBeNull();
  });
});
