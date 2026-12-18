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
