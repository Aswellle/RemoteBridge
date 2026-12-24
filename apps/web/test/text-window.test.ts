import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OVERSCAN,
  buildLineOffsets,
  computeLineWindow,
  computeOffsetWindow,
  countLineCells,
  splitLines,
} from '../src/lib/text-window';

describe('computeLineWindow', () => {
  const base = { totalLines: 1000, lineHeight: 20, viewportHeight: 400 };

  it('renders only the visible range plus overscan', () => {
    const win = computeLineWindow({ ...base, scrollTop: 0 });
    expect(win.start).toBe(0);
    // 400px / 20px = 20 行 + 1 行取整，再加缓冲
    expect(win.end).toBe(20 + 1 + DEFAULT_OVERSCAN);
    expect(win.paddingTop).toBe(0);
    expect(win.paddingBottom).toBe((1000 - win.end) * 20);
  });

  it('keeps the rendered node count bounded regardless of file size', () => {
    const small = computeLineWindow({ ...base, totalLines: 100, scrollTop: 0 });
    const huge = computeLineWindow({ ...base, totalLines: 1_000_000, scrollTop: 0 });
    expect(huge.end - huge.start).toBe(small.end - small.start);
  });

  it('advances the window as the user scrolls', () => {
    const win = computeLineWindow({ ...base, scrollTop: 2000 });
    expect(win.start).toBe(100 - DEFAULT_OVERSCAN);
    expect(win.paddingTop).toBe(win.start * 20);
  });

  it('clamps at the end of the document', () => {
    const win = computeLineWindow({ ...base, scrollTop: 1000 * 20 });
    expect(win.end).toBe(1000);
    expect(win.paddingBottom).toBe(0);
  });

  it('never renders past the total line count', () => {
    const win = computeLineWindow({ totalLines: 5, lineHeight: 20, viewportHeight: 2000, scrollTop: 0 });
    expect(win.start).toBe(0);
    expect(win.end).toBe(5);
    expect(win.paddingBottom).toBe(0);
  });

  it('handles empty and unmeasured layouts without throwing', () => {
    expect(computeLineWindow({ totalLines: 0, lineHeight: 20, viewportHeight: 400, scrollTop: 0 }))
      .toEqual({ start: 0, end: 0, paddingTop: 0, paddingBottom: 0 });
    expect(computeLineWindow({ totalLines: 10, lineHeight: 0, viewportHeight: 0, scrollTop: 0 }))
      .toMatchObject({ start: 0 });
    expect(computeLineWindow({ totalLines: 10, lineHeight: 20, viewportHeight: 400, scrollTop: -50 }))
      .toMatchObject({ start: 0 });
  });

  it('respects a custom overscan', () => {
    const win = computeLineWindow({ ...base, scrollTop: 0, overscan: 0 });
    expect(win.start).toBe(0);
    expect(win.end).toBe(21);
  });
});

describe('splitLines', () => {
  it('returns no lines for empty text', () => {
    expect(splitLines('')).toEqual([]);
  });

  it('keeps a trailing empty line', () => {
    expect(splitLines('a\nb\n')).toEqual(['a', 'b', '']);
  });

  it('does not truncate long lines', () => {
    const long = 'x'.repeat(50_000);
    expect(splitLines(long)[0]).toHaveLength(50_000);
  });
});

describe('countLineCells', () => {
  it('counts ASCII characters one cell each', () => {
    expect(countLineCells('hello')).toBe(5);
  });

  it('advances tabs to the next tab stop', () => {
    expect(countLineCells('\ta')).toBe(3);
    expect(countLineCells('a\tb')).toBe(3);
    expect(countLineCells('ab\tc')).toBe(5);
    expect(countLineCells('\t\t')).toBe(4);
  });

  it('counts wide characters as two cells by default', () => {
    expect(countLineCells('中文')).toBe(4);
    expect(countLineCells('中文，！')).toBe(8);
  });

  it('accepts a measured wide-character width', () => {
    expect(countLineCells('中文', { wideCells: 1.8 })).toBeCloseTo(3.6);
  });

  it('counts surrogate-pair emoji as wide and skips combining marks', () => {
    expect(countLineCells('😀')).toBe(2);
    expect(countLineCells('e\u0301')).toBe(1);
    expect(countLineCells('a\u200Bb')).toBe(2);
  });
});

describe('buildLineOffsets', () => {
  it('gives every line a single row height when wrapping is off', () => {
    const offsets = buildLineOffsets(['a', 'b', 'c'], 0, 20);
    expect(Array.from(offsets)).toEqual([0, 20, 40, 60]);
  });

  it('adds one row height per wrapped visual line', () => {
    const offsets = buildLineOffsets(['x'.repeat(25), 'ok'], 10, 20);
    // 25 格 / 每行 10 格 = 3 个视觉行
    expect(Array.from(offsets)).toEqual([0, 60, 80]);
  });

  it('counts empty lines as one visual line', () => {
    const offsets = buildLineOffsets(['', 'a'], 10, 20);
    expect(Array.from(offsets)).toEqual([0, 20, 40]);
  });

  it('uses the measured wide-character width for CJK lines', () => {
    // 5 个汉字：按 2 格算共 10 格，每行 9 格需要折成 2 行；
    // 实测宽字符 1.8 格时共 9 格，正好 1 行
    expect(buildLineOffsets(['中文中文中'], 9, 20, 2)[1]).toBe(40);
    expect(buildLineOffsets(['中文中文中'], 9, 20, 1.8)[1]).toBe(20);
  });
});

describe('computeOffsetWindow', () => {
  const uniform = () => buildLineOffsets(Array.from({ length: 1000 }, () => 'x'), 10, 20);

  it('matches the fixed-height window when every row has the same height', () => {
    const offsets = uniform();
    for (const scrollTop of [0, 500, 2000, 12_345, 19_999]) {
      const fixed = computeLineWindow({ totalLines: 1000, lineHeight: 20, viewportHeight: 400, scrollTop });
      const variable = computeOffsetWindow({ offsets, viewportHeight: 400, scrollTop });
      expect(variable).toEqual(fixed);
    }
  });

  it('positions the window and spacers from the wrapped heights', () => {
    // 第一行折成 3 个视觉行（60px），其余各 1 行（20px）
    const lines = ['x'.repeat(25), ...Array.from({ length: 9 }, () => 'ok')];
    const offsets = buildLineOffsets(lines, 10, 20);
    const win = computeOffsetWindow({ offsets, viewportHeight: 40, scrollTop: 60, overscan: 0 });
    expect(win.start).toBe(1);
    expect(win.paddingTop).toBe(60);
    // 视口覆盖第 1、2 行（60..100），底边恰好落在第 3 行顶部，end 为不包含的下一行
    expect(win.end).toBe(4);
    expect(win.paddingBottom).toBe(offsets[10] - offsets[4]);
  });

  it('keeps the visible line inside the window for any scroll position', () => {
    const lines = Array.from({ length: 500 }, (_, i) => 'x'.repeat((i % 7) * 8 + 1));
    const offsets = buildLineOffsets(lines, 12, 18);
    const total = offsets[lines.length];
    for (let scrollTop = 0; scrollTop <= total; scrollTop += 37) {
      const win = computeOffsetWindow({ offsets, viewportHeight: 300, scrollTop });
      expect(win.paddingTop).toBe(offsets[win.start]);
      expect(win.paddingBottom).toBeCloseTo(total - offsets[win.end]);
      // 视口顶部所在行必须落在窗口内
      let topLine = 0;
      while (topLine + 1 < lines.length && offsets[topLine + 1] <= scrollTop) topLine++;
      expect(topLine).toBeGreaterThanOrEqual(win.start);
      expect(topLine).toBeLessThan(win.end);
    }
  });

  it('clamps at the end of the document', () => {
    const offsets = uniform();
    const win = computeOffsetWindow({ offsets, viewportHeight: 400, scrollTop: 1000 * 20 });
    expect(win.end).toBe(1000);
    expect(win.paddingBottom).toBe(0);
  });

  it('handles empty input without throwing', () => {
    expect(computeOffsetWindow({ offsets: new Float64Array(1), viewportHeight: 400, scrollTop: 0 }))
      .toEqual({ start: 0, end: 0, paddingTop: 0, paddingBottom: 0 });
  });
});
