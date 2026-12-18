import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OVERSCAN,
  computeLineWindow,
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
