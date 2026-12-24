/**
 * 大文本的窗口化渲染
 *
 * 一次渲染两万行 `<div>` 会把主线程占满（每行一个 DOM 节点，行号列再翻一倍）。
 * 这里只计算「当前视口 + 上下缓冲」需要渲染的行区间，其余用空白撑出高度，
 * 滚动时按需切换——DOM 节点数只与视口高度有关，与文件大小无关。
 */

/** 视口上下额外渲染的行数：缓冲一屏多一点，快速滚动时不会露白 */
export const DEFAULT_OVERSCAN = 40;

export interface LineWindow {
  /** 起始行（0 基，含） */
  start: number;
  /** 结束行（0 基，不含） */
  end: number;
  /** 起始行之前需要占位的高度（像素） */
  paddingTop: number;
  /** 结束行之后需要占位的高度（像素） */
  paddingBottom: number;
}

export interface LineWindowInput {
  /** 总行数 */
  totalLines: number;
  /** 单行高度（像素） */
  lineHeight: number;
  /** 当前滚动位置 */
  scrollTop: number;
  /** 视口高度 */
  viewportHeight: number;
  /** 上下缓冲行数 */
  overscan?: number;
}

/**
 * 计算需要渲染的行区间。
 *
 * 入参越界（负的滚动位置、零高度、行数为 0）时收敛到安全值，不抛错——
 * 布局尚未测量时这些值都是 0，调用方不该为此写分支。
 */
export function computeLineWindow(input: LineWindowInput): LineWindow {
  const totalLines = Math.max(0, Math.floor(input.totalLines));
  const lineHeight = input.lineHeight > 0 ? input.lineHeight : 1;
  const overscan = Math.max(0, Math.floor(input.overscan ?? DEFAULT_OVERSCAN));
  const scrollTop = Math.max(0, input.scrollTop);
  const viewportHeight = Math.max(0, input.viewportHeight);

  if (totalLines === 0) {
    return { start: 0, end: 0, paddingTop: 0, paddingBottom: 0 };
  }

  const firstVisible = Math.floor(scrollTop / lineHeight);
  const visibleCount = Math.ceil(viewportHeight / lineHeight) + 1;

  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(totalLines, firstVisible + visibleCount + overscan);

  return {
    start,
    end,
    paddingTop: start * lineHeight,
    paddingBottom: Math.max(0, (totalLines - end) * lineHeight),
  };
}

/**
 * 把文本切成行。
 *
 * 与 `split('\n')` 的区别：保留末尾空行的语义一致，但不为超长行做任何截断——
 * 单行长度由文件内容决定，截断会让用户看到不完整的代码。
 */
export function splitLines(text: string): string[] {
  if (text === '') return [];
  return text.split('\n');
}

// —— 自动换行后的变高行窗口化 ——
//
// 自动换行开启时一条逻辑行会折成多条视觉行，实际行高不再是固定值。
// 若仍按固定行高估算占位，滚动位置与真实内容会错开（每滚过一个估算行高，
// 窗口跳一行，内容被多顶出去一整行），表现为触屏滚动时内容来回抖动、
// 滚动条与内容不同步。这里按每行的字符格数估算视觉行数，建立累计高度表，
// 窗口与上下占位都从这张表取值，滚动即可与内容 1:1 对齐。

/** 组合符、变体选择符、零宽字符不占格 */
function isZeroWidthCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x200d ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff
  );
}

/** CJK、全角标点、韩文、emoji 等宽字符占两个等宽格 */
function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

export interface CellCountOptions {
  /** 制表符宽度（格数），与 CSS `tab-size` 一致，默认 2 */
  tabSize?: number;
  /** 宽字符占的格数，默认 2；调用方可按实测字体宽度传入（如 1.78） */
  wideCells?: number;
}

/** 计算一行文本在等宽字体下占用的字符格数 */
export function countLineCells(line: string, options: CellCountOptions = {}): number {
  const tabSize = Math.max(1, Math.floor(options.tabSize ?? 2));
  const wideCells = options.wideCells && options.wideCells > 0 ? options.wideCells : 2;
  let cells = 0;
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    if (code === 9) {
      // 制表符跳到下一个制表位，与 CSS tab-size 的行为一致
      cells += tabSize - (cells % tabSize);
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < line.length) {
      const low = line.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        const cp = ((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        if (!isZeroWidthCodePoint(cp)) cells += isWideCodePoint(cp) ? wideCells : 1;
        i++;
        continue;
      }
    }
    if (isZeroWidthCodePoint(code)) continue;
    cells += isWideCodePoint(code) ? wideCells : 1;
  }
  return cells;
}

/**
 * 建立每行顶部的累计高度表：`offsets[i]` 为第 i 行顶部的 y 坐标，
 * `offsets[n]` 为总高度。`cellsPerLine <= 0` 时按不折行处理（每行 1 个视觉行）。
 */
export function buildLineOffsets(
  lines: readonly string[],
  cellsPerLine: number,
  lineHeight: number,
  wideCells = 2,
): Float64Array {
  const offsets = new Float64Array(lines.length + 1);
  const perLine = cellsPerLine > 0 ? Math.floor(cellsPerLine) : 0;
  const rowHeight = lineHeight > 0 ? lineHeight : 1;
  for (let i = 0; i < lines.length; i++) {
    const visual = perLine > 0
      ? Math.max(1, Math.ceil(countLineCells(lines[i], { wideCells }) / perLine))
      : 1;
    offsets[i + 1] = offsets[i] + visual * rowHeight;
  }
  return offsets;
}

export interface OffsetWindowInput {
  /** `buildLineOffsets` 生成的累计高度表 */
  offsets: Float64Array;
  /** 当前滚动位置 */
  scrollTop: number;
  /** 视口高度 */
  viewportHeight: number;
  /** 上下缓冲行数 */
  overscan?: number;
}

/**
 * 基于累计高度表计算需要渲染的行区间。
 * 与 `computeLineWindow` 的返回结构一致，只是每一行的高度由 offsets 决定。
 */
export function computeOffsetWindow(input: OffsetWindowInput): LineWindow {
  const { offsets } = input;
  const totalLines = Math.max(0, offsets.length - 1);
  const overscan = Math.max(0, Math.floor(input.overscan ?? DEFAULT_OVERSCAN));
  const scrollTop = Math.max(0, input.scrollTop);
  const viewportHeight = Math.max(0, input.viewportHeight);

  if (totalLines === 0) {
    return { start: 0, end: 0, paddingTop: 0, paddingBottom: 0 };
  }

  // 二分查找第一条顶部超过 scrollTop 的行，其前一行即视口首行
  let lo = 0;
  let hi = totalLines;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid] <= scrollTop) lo = mid + 1;
    else hi = mid;
  }
  const firstVisible = Math.max(0, lo - 1);

  // 视口底边落在哪一行：第一条顶部超过 scrollTop + viewportHeight 的行，
  // 它的前一行就是最后一条可见行
  const target = scrollTop + viewportHeight;
  lo = firstVisible;
  hi = totalLines;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  const lastVisibleExclusive = Math.min(totalLines, Math.max(firstVisible + 1, lo));

  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(totalLines, lastVisibleExclusive + overscan);
  const total = offsets[totalLines];

  return {
    start,
    end,
    paddingTop: offsets[start],
    paddingBottom: Math.max(0, total - offsets[end]),
  };
}
