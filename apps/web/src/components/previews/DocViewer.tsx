'use client';

import {
  useState,
  useEffect,
  useRef,
  useMemo,
  useCallback,
  type ReactNode,
} from 'react';
import {
  Loader2,
  Search,
  ChevronUp,
  ChevronDown,
  Hash,
  WrapText,
  ZoomIn,
  ZoomOut,
  Copy,
  Printer,
  Check,
  List,
  X,
} from 'lucide-react';
import { escapeHtml, escapeRegExp, renderMarkdown } from '@/lib/markdown';
import { computeLineWindow, DEFAULT_OVERSCAN } from '@/lib/text-window';

interface DocViewerProps {
  /** blob: URL，由 preview 页通过 useFileStream 取回流 */
  url: string;
  fileName: string;
  /** 小写扩展名（不含点），如 "md"、"ts" */
  fileExt: string;
}

type TextEncoding = 'utf-8' | 'gbk' | 'utf-16le';
type Mode = 'markdown' | 'text';

const ENCODING_OPTIONS: { value: TextEncoding; label: string }[] = [
  { value: 'utf-8', label: 'UTF-8' },
  { value: 'gbk', label: 'GBK / GB2312' },
  { value: 'utf-16le', label: 'UTF-16' },
];

// —— 编码 / BOM ——
function detectBom(bytes: Uint8Array): { enc: string; skip: number } {
  if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) return { enc: 'utf-8', skip: 3 };
  if (bytes[0] === 0xFF && bytes[1] === 0xFE) return { enc: 'utf-16le', skip: 2 };
  if (bytes[0] === 0xFE && bytes[1] === 0xFF) return { enc: 'utf-16be', skip: 2 };
  return { enc: 'utf-8', skip: 0 };
}

function decodeBytes(bytes: Uint8Array, enc: string): string {
  try {
    return new TextDecoder(enc, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}


// —— 工具栏按钮 ——
function TblBtn({
  active,
  title,
  onClick,
  children,
}: {
  active?: boolean;
  title?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-md transition-colors ${
        active ? 'bg-primary text-primary-foreground shadow-sm' : 'text-foreground/80 hover:bg-secondary'
      }`}
    >
      {children}
    </button>
  );
}

// —— 搜索 mark 工具 ——
function unwrapMarks(root: HTMLElement) {
  root.querySelectorAll('mark.dv-hl').forEach((m) => {
    const p = m.parentNode;
    if (!p) return;
    p.insertBefore(document.createTextNode(m.textContent || ''), m);
    p.removeChild(m);
    p.normalize();
  });
}

export default function DocViewer({ url, fileName, fileExt }: DocViewerProps) {
  const [content, setContent] = useState('');
  const [bodyBytes, setBodyBytes] = useState<Uint8Array | null>(null);
  const [encoding, setEncoding] = useState<TextEncoding>('utf-8');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [showToc, setShowToc] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  // 当前匹配序号与它所属的搜索词：换词时序号自动回到第 1 个，
  // 不必再用 effect 去重置（effect 里同步 setState 会多一轮级联渲染）
  const [searchCursor, setSearchCursor] = useState<{ query: string; index: number }>({
    query: '',
    index: 0,
  });
  const [searchTotal, setSearchTotal] = useState(0);
  const [lineNumbers, setLineNumbers] = useState(true);
  const [wordWrap, setWordWrap] = useState(true);
  const [fontSize, setFontSize] = useState(16);
  const [copied, setCopied] = useState(false);
  const [activeToc, setActiveToc] = useState('');
  // 窗口化所需：滚动位置与视口高度
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);

  const contentRef = useRef<HTMLDivElement>(null);
  const mdRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const ext = (fileExt || fileName.split('.').pop() || '').toLowerCase();
  const mode: Mode = ext === 'md' ? 'markdown' : 'text';

  const { html: mdHtml, headings } = useMemo(
    () => (mode === 'markdown' ? renderMarkdown(content) : { html: '', headings: [] }),
    [content, mode],
  );

  const lines = useMemo(() => content.split('\n'), [content]);

  // 拉取 blob 并初次解码
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    setContent('');
    setBodyBytes(null);
    fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.arrayBuffer();
      })
      .then((buf) => {
        if (cancelled) return;
        const bytes = new Uint8Array(buf);
        const { enc, skip } = detectBom(bytes);
        const body = bytes.subarray(skip);
        const displayEnc: TextEncoding = enc === 'utf-16be' ? 'utf-16le' : (enc as TextEncoding);
        setEncoding(displayEnc);
        setBodyBytes(body);
        const text = decodeBytes(body, enc);
        setContent(text);
        setLoading(false);
      })
      .catch((e) => {
        if (cancelled) return;
        setError(e?.message || '加载文件失败');
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [url]);

  // 手动切换编码
  useEffect(() => {
    if (!bodyBytes) return;
    const enc = encoding === 'utf-16le' ? 'utf-16le' : encoding;
    setContent(decodeBytes(bodyBytes, enc));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [encoding]);

  // 文本模式的搜索匹配位置。窗口化后 DOM 里只有视口附近的行，
  // 因此导航不能靠查询 `.dv-hl` 节点，必须在行数组上算出全局位置。
  const searchMatches = useMemo(() => {
    if (mode !== 'text' || !query) return [] as { line: number; col: number }[];
    const out: { line: number; col: number }[] = [];
    const r = new RegExp(escapeRegExp(query), 'gi');
    lines.forEach((text, line) => {
      r.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = r.exec(text))) {
        out.push({ line, col: m.index });
        if (m[0].length === 0) r.lastIndex++;
      }
    });
    return out;
  }, [lines, query, mode]);

  // 文本模式的匹配总数直接由匹配表派生，不写进 state：窗口化后每次滚动都会
  // 重渲染，多一个 effect + setState 只会多一轮级联渲染。Markdown 模式的高亮
  // 由 TreeWalker 直接改 DOM，总数仍要单独记录。
  const textMatchTotal = searchMatches.length;
  const matchTotal = mode === 'text' ? textMatchTotal : searchTotal;
  // 序号只在同一个搜索词内有效；换词后从第 1 个开始
  const searchIndex = searchCursor.query === query ? searchCursor.index : 0;
  const setSearchIndex = (index: number) => setSearchCursor({ query, index });

  // Markdown 模式：TreeWalker 在文本节点中高亮搜索词
  useEffect(() => {
    const root = mdRef.current;
    if (mode !== 'markdown' || !root) return;
    unwrapMarks(root);
    setSearchTotal(0);
    setSearchIndex(0);
    if (!query) return;
    const regex = new RegExp(escapeRegExp(query), 'gi');
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n: Node) {
        if (!regex.test(n.textContent || '')) return NodeFilter.FILTER_REJECT;
        regex.lastIndex = 0;
        if (n.parentElement && n.parentElement.closest('mark.dv-hl')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes: Text[] = [];
    let n: Text | null;
    while ((n = walker.nextNode() as Text | null)) nodes.push(n);
    let count = 0;
    for (const node of nodes) {
      const text = node.textContent!;
      const frag = document.createDocumentFragment();
      let last = 0;
      let m: RegExpExecArray | null;
      regex.lastIndex = 0;
      while ((m = regex.exec(text))) {
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        const mark = document.createElement('mark');
        mark.className = 'dv-hl';
        mark.textContent = m[0];
        frag.appendChild(mark);
        count++;
        last = m.index + m[0].length;
        if (m[0].length === 0) regex.lastIndex++;
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      node.parentNode?.replaceChild(frag, node);
    }
    setSearchTotal(count);
    setSearchIndex(count > 0 ? 1 : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, mdHtml, mode]);

  // 打开搜索时聚焦输入框
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  // 文本模式：构建每行高亮片段。带上片段起始列，才能把「当前匹配」
  // （searchIndex 指向的那一处）单独标出来——窗口化后不能靠遍历 DOM 节点。
  const buildSegments = useCallback(
    (text: string): { hi: boolean; t: string; start: number }[] => {
      if (!query) return [{ hi: false, t: text, start: 0 }];
      const segs: { hi: boolean; t: string; start: number }[] = [];
      const r = new RegExp(escapeRegExp(query), 'gi');
      let last = 0;
      let m: RegExpExecArray | null;
      while ((m = r.exec(text))) {
        if (m.index > last) segs.push({ hi: false, t: text.slice(last, m.index), start: last });
        segs.push({ hi: true, t: m[0], start: m.index });
        last = m.index + m[0].length;
        if (m[0].length === 0) r.lastIndex++;
      }
      if (last < text.length) segs.push({ hi: false, t: text.slice(last), start: last });
      return segs;
    },
    [query],
  );

  // 当前匹配在全局匹配表里的位置，用来给对应片段加选中样式
  const activeMatch = mode === 'text' && searchIndex > 0 ? searchMatches[searchIndex - 1] : undefined;

  // TOC 滚动高亮
  useEffect(() => {
    if (mode !== 'markdown' || !showToc || !headings.length) return;
    const root = contentRef.current;
    if (!root) return;
    const opts: IntersectionObserverInit = { root, rootMargin: '0px 0px -60% 0px', threshold: 0 };
    const entries = new Map<string, IntersectionObserverEntry>();
    const obs = new IntersectionObserver((list) => {
      for (const e of list) entries.set(e.target.id, e);
      let cur = '';
      let best = Infinity;
      for (const [id, e] of entries) {
        const el = root.querySelector<HTMLElement>('#' + CSS.escape(id));
        if (!el) continue;
        const abs = el.getBoundingClientRect().top - root.getBoundingClientRect().top;
        if (e.isIntersecting && abs >= -4 && abs < best) {
          best = abs;
          cur = id;
        }
      }
      if (cur) setActiveToc(cur);
    }, opts);
    headings.forEach((h) => {
      const el = root.querySelector<HTMLElement>('#' + CSS.escape(h.id));
      if (el) obs.observe(el);
    });
    return () => obs.disconnect();
  }, [mode, showToc, headings, mdHtml]);

  const scrollToHeading = useCallback((id: string) => {
    const el = document.getElementById(id);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  // 单行高度：字号 × 行高倍数（与下面行号列、pre 的 lineHeight 一致）
  const lineHeight = fontSize * 1.6;

  // 只渲染视口附近的行：DOM 节点数与文件行数解耦。
  // 行号列与内容行共用同一个窗口，否则滚动时两边会错位。
  const lineWindow = useMemo(
    () =>
      computeLineWindow({
        totalLines: lines.length,
        lineHeight,
        scrollTop,
        viewportHeight,
        overscan: DEFAULT_OVERSCAN,
      }),
    [lines.length, lineHeight, scrollTop, viewportHeight],
  );

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
  }, []);

  // 视口高度变化（窗口缩放、工具栏换行）需要重新计算窗口
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    setViewportHeight(el.clientHeight);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setViewportHeight(el.clientHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, [mode]);

  const goSearch = useCallback(
    (dir: number) => {
      const root = contentRef.current;
      if (!root) return;

      // 文本模式：窗口化后 DOM 里只有视口附近的行，按全局匹配表定位，
      // 滚动到目标行所在的偏移量，等窗口重算后再把那一行标成当前匹配。
      if (mode === 'text') {
        const total = searchMatches.length;
        if (!total) return;
        let cur = searchIndex - 1;
        if (cur < 0 || cur >= total) cur = dir > 0 ? 0 : total - 1;
        let ni = cur + dir;
        if (ni >= total) ni = 0;
        if (ni < 0) ni = total - 1;
        const target = searchMatches[ni];
        const offset = target.line * lineHeight;
        const center = offset - root.clientHeight / 2 + lineHeight / 2;
        root.scrollTo({ top: Math.max(0, center), behavior: 'smooth' });
        setSearchIndex(ni + 1);
        return;
      }

      const marks = root.querySelectorAll<HTMLElement>('.dv-hl');
      if (!marks.length) return;
      let cur = searchIndex - 1;
      if (cur < 0 || cur >= marks.length) cur = dir > 0 ? 0 : marks.length - 1;
      let ni = cur + dir;
      if (ni >= marks.length) ni = 0;
      if (ni < 0) ni = marks.length - 1;
      marks.forEach((m) => m.classList.remove('dv-hl-active'));
      const el = marks[ni];
      el.classList.add('dv-hl-active');
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setSearchIndex(ni + 1);
    },
    [searchIndex, mode, searchMatches, lineHeight],
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* 忽略 */
    }
  };

  const handlePrint = () => {
    const body =
      mode === 'markdown'
        ? mdHtml
        : `<pre style="white-space:${wordWrap ? 'pre-wrap' : 'pre'};font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:${fontSize}px">${escapeHtml(
            content,
          )}</pre>`;
    const css =
      'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;padding:24px;color:#111;line-height:1.7;font-size:14px}' +
      'h1,h2,h3,h4,h5,h6{margin-top:1.4em;margin-bottom:.6em;line-height:1.3}' +
      'h1{font-size:2em;border-bottom:1px solid #ddd;padding-bottom:.3em}' +
      'h2{font-size:1.5em;border-bottom:1px solid #eee;padding-bottom:.25em}' +
      'h3{font-size:1.25em}' +
      'code{background:#f5f5f5;padding:2px 6px;border-radius:4px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em}' +
      'pre{background:#f5f5f5;padding:16px;border-radius:8px;overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}' +
      'pre code{background:none;padding:0}' +
      'blockquote{border-left:4px solid #ddd;margin:1em 0;padding:0 1em;color:#555}' +
      'table{border-collapse:collapse;width:100%}th,td{border:1px solid #ddd;padding:8px 12px}th{background:#f5f5f5}' +
      'img{max-width:100%}a{color:#2563eb}hr{border:none;border-top:1px solid #ddd;margin:2em 0}';
    const w = window.open('', '_blank');
    if (!w) return;
    w.document.write(
      `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(
        fileName,
      )}</title><style>${css}</style></head><body>${body}</body></html>`,
    );
    w.document.close();
    w.focus();
    setTimeout(() => w.print(), 200);
  };

  const closeSearch = () => {
    setSearchOpen(false);
    setQuery('');
  };

  const zoomIn = () => setFontSize((s) => Math.min(s + 2, 28));
  const zoomOut = () => setFontSize((s) => Math.max(s - 2, 10));

  return (
    // h-dvh 而非 h-screen：iOS 地址栏伸缩时 100vh 比可视区域高，底部工具栏会被裁掉
    <div className="flex h-dvh flex-col bg-background pb-[env(safe-area-inset-bottom)] text-foreground">
      {/* —— 顶部工具栏 —— */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 bg-card border-b border-border flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          {/* 目录仅 Markdown 且存在标题时出现；纯文本、无标题文件与窄屏下不渲染，
              避免出现点了没有任何变化的无效开关 */}
          {mode === 'markdown' && headings.length > 0 && (
            <button
              type="button"
              onClick={() => setShowToc((v) => !v)}
              title={showToc ? '隐藏目录' : '显示目录'}
              aria-label={showToc ? '隐藏目录' : '显示目录'}
              aria-expanded={showToc}
              aria-controls="doc-viewer-toc"
              className={`hidden md:inline-flex p-1.5 rounded-md transition-colors ${
                showToc ? 'bg-primary text-primary-foreground' : 'hover:bg-secondary text-foreground/80'
              }`}
            >
              <List className="w-4 h-4" aria-hidden="true" />
            </button>
          )}
          <span className="text-sm font-medium truncate max-w-[40vw]" title={fileName}>
            {fileName}
          </span>
          {ext && (
            <span className="text-[10px] uppercase px-1.5 py-0.5 rounded bg-secondary text-muted-foreground">
              {ext}
            </span>
          )}
          <div className="w-px h-5 bg-border mx-1 hidden sm:block" />
        </div>

        <div className="flex items-center gap-1 flex-wrap">
          <TblBtn active={lineNumbers} title="行号" onClick={() => setLineNumbers((v) => !v)}>
            <Hash className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">行号</span>
          </TblBtn>
          <TblBtn active={wordWrap} title="自动换行" onClick={() => setWordWrap((v) => !v)}>
            <WrapText className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">换行</span>
          </TblBtn>
          <button
            type="button"
            title="搜索"
            onClick={() => setSearchOpen((v) => !v)}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-md transition-colors ${
              searchOpen ? 'bg-primary text-primary-foreground shadow-sm' : 'text-foreground/80 hover:bg-secondary'
            }`}
          >
            <Search className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">搜索</span>
          </button>
          {mode === 'text' && (
            <select
              value={encoding}
              onChange={(e) => setEncoding(e.target.value as TextEncoding)}
              className="text-xs px-2 py-1 bg-secondary text-foreground rounded-md cursor-pointer border-0 focus:outline-hidden focus:ring-2 focus:ring-ring"
              title="切换文件编码"
              aria-label="文件编码"
            >
              {ENCODING_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          )}
          <TblBtn title="复制全文" onClick={handleCopy}>
            {copied ? <Check className="w-3.5 h-3.5" aria-hidden="true" /> : <Copy className="w-3.5 h-3.5" aria-hidden="true" />}
            <span className="hidden sm:inline">{copied ? '已复制' : '复制'}</span>
          </TblBtn>
          <TblBtn title="打印" onClick={handlePrint}>
            <Printer className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">打印</span>
          </TblBtn>

          <div className="w-px h-5 bg-border mx-1" />
          <button type="button" title="缩小字体" aria-label="缩小字体" onClick={zoomOut} className="p-1.5 rounded-md text-foreground/80 hover:bg-secondary">
            <ZoomOut className="w-4 h-4" aria-hidden="true" />
          </button>
          <span className="text-xs text-muted-foreground w-8 text-center">{fontSize}px</span>
          <button type="button" title="放大字体" aria-label="放大字体" onClick={zoomIn} className="p-1.5 rounded-md text-foreground/80 hover:bg-secondary">
            <ZoomIn className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* —— 搜索栏 —— */}
      {searchOpen && (
        <div className="flex items-center gap-2 px-3 py-2 bg-card border-b border-border">
          <div className="flex items-center flex-1 max-w-md bg-secondary/60 rounded-md px-2">
            <Search className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
            <input
              ref={searchInputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') goSearch(e.shiftKey ? -1 : 1);
                if (e.key === 'Escape') closeSearch();
              }}
              placeholder="搜索…（回车下一个，Shift+回车上一个）"
              aria-label="搜索文档内容"
              className="flex-1 bg-transparent text-base sm:text-sm px-2 py-1.5 focus:outline-hidden focus:ring-2 focus:ring-ring rounded-md placeholder:text-muted-foreground"
            />
            {query && (
              <span className="text-xs text-muted-foreground whitespace-nowrap">
                {matchTotal > 0 ? `${searchIndex}/${matchTotal}` : '0/0'}
              </span>
            )}
          </div>
          <button type="button" title="上一个" aria-label="上一个匹配" onClick={() => goSearch(-1)} className="p-1.5 rounded-md hover:bg-secondary text-foreground/80">
            <ChevronUp className="w-4 h-4" aria-hidden="true" />
          </button>
          <button type="button" title="下一个" aria-label="下一个匹配" onClick={() => goSearch(1)} className="p-1.5 rounded-md hover:bg-secondary text-foreground/80">
            <ChevronDown className="w-4 h-4" aria-hidden="true" />
          </button>
          <button type="button" title="关闭" aria-label="关闭搜索" onClick={closeSearch} className="p-1.5 rounded-md hover:bg-secondary text-foreground/80">
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* —— 主体：TOC + 内容 —— */}
      <div className="flex flex-1 overflow-hidden">
        {mode === 'markdown' && showToc && headings.length > 0 && (
          <aside
            id="doc-viewer-toc"
            className="w-56 shrink-0 border-r border-border bg-card/40 overflow-y-auto py-3 hidden md:block"
          >
            <div className="px-3 pb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              目录
            </div>
            <nav className="flex flex-col">
              {headings.map((h) => (
                <a
                  key={h.id}
                  href={'#' + h.id}
                  onClick={(e) => {
                    e.preventDefault();
                    scrollToHeading(h.id);
                  }}
                  className={`truncate px-3 py-1 text-sm transition-colors hover:text-accent-text hover:bg-secondary/60 ${
                    activeToc === h.id ? 'text-accent-text bg-secondary/60 border-l-2 border-primary' : 'text-foreground/70 border-l-2 border-transparent'
                  }`}
                  style={{ paddingLeft: `${(h.level - 1) * 12 + 12}px` }}
                  title={h.text}
                >
                  {h.text}
                </a>
              ))}
            </nav>
          </aside>
        )}

        <div ref={contentRef} onScroll={handleScroll} className="flex-1 overflow-auto">

          {loading ? (
            <div className="flex flex-col items-center justify-center h-full gap-3 text-muted-foreground">
              <Loader2 className="w-8 h-8 animate-spin text-primary" aria-hidden="true" />
              <span className="text-sm">正在加载文件…</span>
            </div>
          ) : error ? (
            <div className="flex flex-col items-center justify-center h-full gap-3 p-6 text-center">
              <X className="w-10 h-10 text-destructive" aria-hidden="true" />
              <p role="alert" className="text-sm text-danger-text">{error}</p>
              <p className="text-xs text-muted-foreground">{fileName}</p>
            </div>
          ) : mode === 'markdown' ? (
            <div
              ref={mdRef}
              className="dv-prose p-6 max-w-4xl mx-auto"
              style={{ fontSize: `${fontSize}px` }}
              dangerouslySetInnerHTML={{ __html: mdHtml }}
            />
          ) : (
            <div className="flex">
              {lineNumbers && (
                <div
                  className="shrink-0 text-right select-none border-r border-border bg-card/30 pr-3"
                  aria-hidden="true"
                  style={{ paddingTop: lineWindow.paddingTop + 16, paddingBottom: lineWindow.paddingBottom + 16 }}
                >
                  {lines.slice(lineWindow.start, lineWindow.end).map((_, offset) => (
                    <div
                      key={lineWindow.start + offset}
                      className="text-muted-foreground"
                      style={{
                        lineHeight: 1.6,
                        fontSize: `${fontSize}px`,
                        height: lineHeight,
                        fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
                      }}
                    >
                      {lineWindow.start + offset + 1}
                    </div>
                  ))}
                </div>
              )}
              <pre
                className="flex-1 pl-4 overflow-x-auto"
                style={{
                  fontSize: `${fontSize}px`,
                  fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
                  whiteSpace: wordWrap ? 'pre-wrap' : 'pre',
                  wordBreak: wordWrap ? 'break-all' : 'normal',
                  tabSize: 2,
                  lineHeight: '1.6',
                  margin: 0,
                  paddingTop: `calc(1rem + ${lineWindow.paddingTop}px)`,
                  paddingBottom: `calc(1rem + ${lineWindow.paddingBottom}px)`,
                }}
              >
                <code>
                  {lines.slice(lineWindow.start, lineWindow.end).map((line, offset) => {
                    const lineIndex = lineWindow.start + offset;
                    return (
                      <div key={lineIndex}>
                        {buildSegments(line).map((seg, j) => {
                          if (!seg.hi) return <span key={j}>{seg.t}</span>;
                          const isActive =
                            activeMatch?.line === lineIndex && activeMatch?.col === seg.start;
                          return (
                            <mark
                              key={j}
                              className={isActive ? 'dv-hl dv-hl-active' : 'dv-hl'}
                              data-dv-active={isActive ? 'true' : undefined}
                            >
                              {seg.t}
                            </mark>
                          );
                        })}
                      </div>
                    );
                  })}
                </code>
              </pre>
            </div>
          )}
        </div>
      </div>

      {/* —— 底部状态栏 —— */}
      <div className="flex items-center justify-between px-4 py-1.5 bg-card border-t border-border text-xs text-muted-foreground">
        <span>
          {fileName}
          {ext && <span className="uppercase"> · {ext}</span>}
        </span>
        <span>
          {lines.length.toLocaleString()} 行 · {content.length.toLocaleString()} 字符
          {matchTotal > 0 && query && ` · 匹配 ${matchTotal}`}
        </span>
      </div>

      {/* —— Markdown 样式（暗色/亮色自动适配） —— */}
      <style dangerouslySetInnerHTML={{ __html: `
        .dv-prose { color: hsl(var(--foreground)); line-height: 1.75; }
        .dv-prose h1 { font-size: 2em; font-weight: 700; margin: 1.4em 0 .6em; padding-bottom: .3em; border-bottom: 1px solid hsl(var(--border)); line-height: 1.3; }
        .dv-prose h2 { font-size: 1.5em; font-weight: 600; margin: 1.4em 0 .6em; padding-bottom: .25em; border-bottom: 1px solid hsl(var(--border)); line-height: 1.3; }
        .dv-prose h3 { font-size: 1.25em; font-weight: 600; margin: 1.4em 0 .6em; line-height: 1.3; }
        .dv-prose h4 { font-size: 1.1em; font-weight: 600; margin: 1.2em 0 .5em; }
        .dv-prose h5, .dv-prose h6 { font-size: 1em; font-weight: 600; margin: 1.2em 0 .5em; }
        .dv-prose p { margin: .9em 0; }
        .dv-prose .dv-link { color: hsl(var(--primary)); text-decoration: underline; text-underline-offset: 2px; }
        .dv-prose .dv-link:hover { text-decoration: none; }
        .dv-prose .dv-code-inline { background: hsl(var(--secondary)); padding: 2px 6px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace; font-size: .9em; color: hsl(var(--primary)); }
        .dv-prose .dv-pre { background: hsl(var(--secondary)); padding: 16px; border-radius: 8px; overflow-x: auto; margin: 1em 0; position: relative; }
        .dv-prose .dv-code-block { font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace; font-size: .9em; white-space: pre; }
        .dv-prose .dv-code-lang { position: absolute; top: 4px; right: 8px; font-size: .7em; color: hsl(var(--muted-foreground)); opacity: .7; }
        .dv-prose .dv-blockquote { border-left: 4px solid hsl(var(--primary) / .4); margin: 1em 0; padding: .25em 1em; color: hsl(var(--muted-foreground)); background: hsl(var(--secondary) / .3); border-radius: 0 6px 6px 0; }
        .dv-prose .dv-ul { list-style: disc; padding-left: 1.5em; margin: .8em 0; }
        .dv-prose .dv-ol { list-style: decimal; padding-left: 1.5em; margin: .8em 0; }
        .dv-prose li { margin: .3em 0; }
        .dv-prose .dv-table { width: 100%; border-collapse: collapse; margin: 1em 0; }
        .dv-prose .dv-table th, .dv-prose .dv-table td { border: 1px solid hsl(var(--border)); padding: 8px 12px; text-align: left; }
        .dv-prose .dv-table th { background: hsl(var(--secondary)); font-weight: 600; }
        .dv-prose .dv-img { max-width: 100%; border-radius: 6px; margin: .5em 0; }
        .dv-prose .dv-hr { border: none; border-top: 1px solid hsl(var(--border)); margin: 2em 0; }
        .dv-prose strong { font-weight: 700; }
        .dv-prose em { font-style: italic; }
        mark.dv-hl { background: hsl(var(--warning) / .5); color: inherit; border-radius: 2px; padding: 0 1px; }
        mark.dv-hl-active { background: hsl(var(--destructive) / .5); outline: 2px solid hsl(var(--destructive) / .6); }
      `}} />
    </div>
  );
}
