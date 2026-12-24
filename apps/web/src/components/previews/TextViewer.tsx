'use client';

import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { Loader2, Hash, WrapText, ZoomIn, ZoomOut } from 'lucide-react';
import { computeLineWindow, splitLines, DEFAULT_OVERSCAN } from '@/lib/text-window';

interface TextViewerProps {
  // 原始文件字节（BOM 未剥离），由 usePreview 直接传入，无需二次 fetch blob URL
  rawBytes: Uint8Array;
  fileName: string;
  /** Whether this is a partial preview of a large file */
  isPartial?: boolean;
  /** 发起完整文件下载（分段预览时用户由此获取全部内容） */
  onDownload?: () => void;
}

type TextEncoding = 'utf-8' | 'gbk' | 'utf-16le';

const ENCODING_OPTIONS: { value: TextEncoding; label: string }[] = [
  { value: 'utf-8',    label: 'UTF-8'        },
  { value: 'gbk',      label: 'GBK / GB2312' },
  { value: 'utf-16le', label: 'UTF-16'        },
];

// 从 BOM 字节推断编码，返回编码名和应跳过的 BOM 字节数
function detectBom(bytes: Uint8Array): { enc: string; skip: number } {
  if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) return { enc: 'utf-8',    skip: 3 };
  if (bytes[0] === 0xFF && bytes[1] === 0xFE)                        return { enc: 'utf-16le', skip: 2 };
  if (bytes[0] === 0xFE && bytes[1] === 0xFF)                        return { enc: 'utf-16be', skip: 2 };
  return { enc: 'utf-8', skip: 0 };
}

function decodeBytes(bytes: Uint8Array, enc: string): string {
  try {
    return new TextDecoder(enc, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

export default function TextViewer({ rawBytes, fileName, isPartial, onDownload }: TextViewerProps) {
  const [content, setContent]             = useState('');
  // 行数组单独持有：窗口化渲染需要按行下标取内容
  const [lines, setLines]                   = useState<string[]>([]);
  const [scrollTop, setScrollTop]           = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);


  const [encoding, setEncoding]           = useState<TextEncoding>('utf-8');
  const [bodyBytes, setBodyBytes]         = useState<Uint8Array | null>(null); // BOM 已剥离
  const [lineCount, setLineCount]         = useState(0);
  const [wordWrap, setWordWrap]           = useState(true);
  const [showLineNumbers, setShowLineNumbers] = useState(true);
  const [fontSize, setFontSize]           = useState(14);
  const preRef = useRef<HTMLPreElement>(null);

  const ext = fileName.split('.').pop()?.toLowerCase() || '';

  // rawBytes 变化时：BOM 检测 + 初次解码
  useEffect(() => {
    if (!rawBytes) return;
    const { enc, skip } = detectBom(rawBytes);
    const body = rawBytes.subarray(skip);
    // utf-16be 无对应选择器项，映射到 utf-16le 显示（已用正确解码器解码）
    const displayEnc: TextEncoding = enc === 'utf-16be' ? 'utf-16le' : enc as TextEncoding;
    setEncoding(displayEnc);
    setBodyBytes(body);
    const text = decodeBytes(body, enc);
    setContent(text);
    setLines(splitLines(text));
    setLineCount(text.split('\n').length);
  }, [rawBytes]);

  // 用户手动切换编码时重新解码（bodyBytes 未变，仅 encoding 变）
  useEffect(() => {
    if (!bodyBytes) return;
    const text = decodeBytes(bodyBytes, encoding);
    setContent(text);
    setLines(splitLines(text));
    setLineCount(text.split('\n').length);
  // bodyBytes 变化由上面的 effect 处理（那里同时设置了 encoding），
  // 此 effect 只响应用户手动改 encoding，不需要把 bodyBytes 列为依赖
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [encoding]);

  const handleZoomIn  = () => setFontSize(p => Math.min(p + 2, 28));
  const handleZoomOut = () => setFontSize(p => Math.max(p - 2, 10));

  // 单行高度：字号 × 行高倍数（与下面 pre 的 lineHeight 一致）
  const lineHeight = fontSize * 1.6;

  // 只渲染视口附近的行：DOM 节点数只与视口高度有关，与文件行数无关
  const lineWindow = useMemo(
    () => computeLineWindow({
      totalLines: lines.length,
      lineHeight,
      scrollTop,
      viewportHeight,
      overscan: DEFAULT_OVERSCAN,
    }),
    [lines.length, lineHeight, scrollTop, viewportHeight],
  );

  const visibleLines = useMemo(
    () => lines.slice(lineWindow.start, lineWindow.end),
    [lines, lineWindow.start, lineWindow.end],
  );

  // 关闭窗口化（行数很少）时仍走同一条路径：区间恰好覆盖全部行
  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
  }, []);

  // 视口高度变化（窗口缩放、工具栏折叠）需要重新计算窗口
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    setViewportHeight(el.clientHeight);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setViewportHeight(el.clientHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // rawBytes 为空时显示加载中（通常不会出现，因为父组件仅在 rawBytes 存在时渲染本组件）
  if (!rawBytes) {
    return (
      <div className="flex items-center justify-center h-96">
        <Loader2 className="animate-spin h-8 w-8 text-primary" aria-hidden="true" />
      </div>
    );
  }

  return (
    // 根节点用 flex-1 + min-h-0 而不是 h-full：弹窗只有 max-h 约束，
    // 百分比高度在那种父级下解析不出确定值，会让下面 scrollRef 的 clientHeight
    // 等于内容高度，窗口化随之失效
    <div className="flex flex-col flex-1 min-h-0">
      {/* 工具栏 */}
      {/* P1-08: 大文件分段预览提示 */}
      {isPartial && (
        <div className="px-4 py-2 bg-warning/10 border-b border-warning/30 text-xs text-warning">
          ⚠️ 文件过大，仅显示前 1MB 内容。完整内容请下载后查看。
        </div>
      )}

      {/* 工具栏：所有控件放进同一个换行容器，由 flex 自然折行。
          窄屏下折成两行（统计+开关一行，编码+缩放一行），既不压成竖排，
          也不会因为左右分组各自换行而多出一整行 */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-2 px-3 py-2 bg-card border-b border-border sm:gap-x-3 sm:px-4">
        <span className="shrink-0 whitespace-nowrap text-sm text-muted-foreground">{lineCount.toLocaleString()} 行</span>
        <div className="hidden h-4 w-px shrink-0 bg-secondary sm:block" />
        <button
          onClick={() => setShowLineNumbers(v => !v)}
          className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-2 py-1 text-xs pointer-coarse:min-h-[44px] ${showLineNumbers ? 'bg-primary text-primary-foreground' : 'bg-secondary text-foreground'}`}
        >
          <Hash className="w-3 h-3" aria-hidden="true" />
          行号
        </button>
        <button
          onClick={() => setWordWrap(v => !v)}
          className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-2 py-1 text-xs pointer-coarse:min-h-[44px] ${wordWrap ? 'bg-primary text-primary-foreground' : 'bg-secondary text-foreground'}`}
        >
          <WrapText className="w-3 h-3" aria-hidden="true" />
          自动换行
        </button>
        {/* 编码选择器：GBK 对应 Windows ANSI/记事本传统编码 */}
        <select
          value={encoding}
          onChange={e => setEncoding(e.target.value as TextEncoding)}
          className="shrink-0 cursor-pointer whitespace-nowrap rounded border-0 bg-secondary px-2 py-1 text-xs text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring pointer-coarse:min-h-[44px] pointer-coarse:text-base"
          title="切换文件编码"
          aria-label="文件编码"
        >
          {ENCODING_OPTIONS.map(o => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <button onClick={handleZoomOut} className="inline-flex items-center justify-center rounded p-1 hover:bg-secondary pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]" title="缩小字体" aria-label="缩小字体">
            <ZoomOut className="w-4 h-4" aria-hidden="true" />
          </button>
          <span className="whitespace-nowrap text-xs text-muted-foreground">{fontSize}px</span>
          <button onClick={handleZoomIn} className="inline-flex items-center justify-center rounded p-1 hover:bg-secondary pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]" title="放大字体" aria-label="放大字体">
            <ZoomIn className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* 代码区：只渲染视口附近的行，其余用上下占位撑出滚动高度。
          行号与正文放进同一行内渲染：折行时行号跟随逻辑行首行，
          而不是独立一列按固定行高往下走、越滚越错位 */}
      <div ref={scrollRef} onScroll={handleScroll} className="flex-1 min-h-0 overflow-auto bg-background">
        <pre
          ref={preRef}
          className={`m-0 ${wordWrap ? 'w-full' : 'w-max min-w-full'}`}
          style={{
            fontSize: `${fontSize}px`,
            fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
            tabSize: 2,
            paddingTop: lineWindow.paddingTop + 16,
            paddingBottom: lineWindow.paddingBottom + 16,
          }}
        >
          <code className="block">
            {visibleLines.map((line, offset) => {
              const lineNo = lineWindow.start + offset + 1;
              return (
                <div key={lineNo} className="flex" style={{ minHeight: lineHeight }}>
                  {showLineNumbers && (
                    <span
                      aria-hidden="true"
                      className="sticky left-0 z-10 shrink-0 select-none border-r border-border bg-background pl-1 pr-4 text-right text-muted-foreground"
                      style={{
                        width: `calc(${String(Math.max(lines.length, 1)).length}ch + 1.25rem)`,
                        fontSize: `${fontSize}px`,
                        lineHeight: 1.6,
                        fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
                      }}
                    >
                      {lineNo}
                    </span>
                  )}
                  <span
                    className="min-w-0 flex-1 px-4 text-foreground"
                    style={{
                      fontSize: `${fontSize}px`,
                      lineHeight: 1.6,
                      fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
                      whiteSpace: wordWrap ? 'pre-wrap' : 'pre',
                      wordBreak: wordWrap ? 'break-all' : 'normal',
                      tabSize: 2,
                    }}
                  >
                    {line}
                  </span>
                </div>
              );
            })}
          </code>
        </pre>
      </div>
      {/* 底部信息栏 */}
      <div className="flex items-center justify-between gap-2 border-t border-border bg-card px-4 pb-[calc(0.5rem_+_env(safe-area-inset-bottom))] pt-2 text-xs text-muted-foreground sm:pb-2">
        <span className="min-w-0 truncate" title={fileName}>{fileName} · {ext.toUpperCase()}</span>
        <div className="flex shrink-0 items-center gap-2">
          <span>{content.length.toLocaleString()} 字符</span>
          {isPartial && (
            <button
              onClick={onDownload}
              className="rounded bg-secondary px-2 py-0.5 text-xs transition-colors hover:bg-primary hover:text-primary-foreground pointer-coarse:min-h-[44px] pointer-coarse:px-3"
              title="加载更多内容（下载完整文件）"
            >
              下载查看全部
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
