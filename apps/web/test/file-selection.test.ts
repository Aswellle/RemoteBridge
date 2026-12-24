import { describe, expect, it } from 'vitest';
import {
  MAX_BULK_DOWNLOAD,
  selectRange,
  toggleAllSelected,
  toggleSelected,
} from '../src/lib/file-selection';

describe('file-selection', () => {
  it('adds and removes a path', () => {
    const empty = new Set<string>();
    const added = toggleSelected(empty, '/a.txt');
    expect([...added]).toEqual(['/a.txt']);
    expect(empty.size).toBe(0);

    const removed = toggleSelected(added, '/a.txt');
    expect(removed.size).toBe(0);
  });

  it('refuses to add beyond the limit but still allows deselecting', () => {
    const full = new Set(Array.from({ length: MAX_BULK_DOWNLOAD }, (_, i) => `/f${i}`));
    const unchanged = toggleSelected(full, '/extra');
    expect(unchanged.size).toBe(MAX_BULK_DOWNLOAD);
    expect(unchanged.has('/extra')).toBe(false);

    const removed = toggleSelected(full, '/f0');
    expect(removed.size).toBe(MAX_BULK_DOWNLOAD - 1);
  });

  it('selects all visible paths up to the limit', () => {
    const paths = Array.from({ length: 25 }, (_, i) => `/f${i}`);
    const selected = toggleAllSelected(new Set(), paths);
    expect(selected.size).toBe(MAX_BULK_DOWNLOAD);
    expect(selected.has('/f0')).toBe(true);
    expect(selected.has('/f20')).toBe(false);
  });

  it('clears the visible selection when everything is already selected', () => {
    const paths = ['/a', '/b'];
    const selected = new Set(paths);
    expect(toggleAllSelected(selected, paths).size).toBe(0);
  });

  it('keeps selections outside the visible page', () => {
    const selected = new Set(['/other']);
    const next = toggleAllSelected(selected, ['/a']);
    expect([...next].sort()).toEqual(['/a', '/other']);
  });

  it('does nothing for an empty file list', () => {
    expect(toggleAllSelected(new Set(), []).size).toBe(0);
  });

  it('selectRange 支持正向与反向连续选择并保留区间外选择、遵守上限', () => {
    const paths = ['a', 'b', 'c', 'd', 'e'];
    expect([...selectRange(new Set(['z']), paths, 1, 3)].sort()).toEqual(['b', 'c', 'd', 'z']);
    expect([...selectRange(new Set(), paths, 4, 2)].sort()).toEqual(['c', 'd', 'e']);
    const capped = selectRange(new Set(['x', 'y']), paths, 0, 4, 4);
    expect(capped.size).toBe(4);
    expect(capped.has('x') && capped.has('y')).toBe(true);
  });
});
