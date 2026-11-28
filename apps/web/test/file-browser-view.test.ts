import { describe, it, expect } from 'vitest';
import { applyFileView, paginate } from '../src/lib/file-browser-view';

function entry(overrides: Record<string, unknown> = {}) {
  return {
    name: 'a.txt',
    path: '/docs/a.txt',
    type: 'file',
    size: 10,
    modifiedAt: 100,
    extension: 'txt',
    isPreviewable: true,
    ...overrides,
  } as never;
}

describe('applyFileView — filtering', () => {
  it('matches names case-insensitively', () => {
    const entries = [entry({ name: 'Report.PDF', extension: 'pdf' }), entry({ name: 'notes.txt' })];
    const result = applyFileView(entries, { query: 'report' });
    expect(result.map((e) => e.name)).toEqual(['Report.PDF']);
  });

  it('filters by type group without leaking directories', () => {
    const entries = [
      entry({ name: 'dir', type: 'dir', extension: '' }),
      entry({ name: 'photo.png', extension: 'png' }),
      entry({ name: 'doc.pdf', extension: 'pdf' }),
      entry({ name: 'clip.mp4', extension: 'mp4' }),
      entry({ name: 'blob.bin', extension: 'bin' }),
    ];
    expect(applyFileView(entries, { typeFilter: 'folders' }).map((e) => e.name)).toEqual(['dir']);
    expect(applyFileView(entries, { typeFilter: 'images' }).map((e) => e.name)).toEqual(['photo.png']);
    expect(applyFileView(entries, { typeFilter: 'documents' }).map((e) => e.name)).toEqual(['doc.pdf']);
    expect(applyFileView(entries, { typeFilter: 'media' }).map((e) => e.name)).toEqual(['clip.mp4']);
    expect(applyFileView(entries, { typeFilter: 'other' }).map((e) => e.name)).toEqual(['blob.bin']);
  });

  it('returns everything for the default view', () => {
    const entries = [entry({ name: 'b.txt' }), entry({ name: 'a.txt' })];
    expect(applyFileView(entries)).toHaveLength(2);
  });
});

describe('applyFileView — sorting', () => {
  const entries = [
    entry({ name: 'file10.txt', size: 10, modifiedAt: 10 }),
    entry({ name: 'file2.txt', size: 20, modifiedAt: 20 }),
    entry({ name: 'folder', type: 'dir', extension: '', size: 0, modifiedAt: 30 }),
  ];

  it('always keeps directories before files', () => {
    expect(applyFileView(entries, { sortKey: 'size' }).map((e) => e.name))
      .toEqual(['folder', 'file10.txt', 'file2.txt']);
  });

  it('sorts names naturally', () => {
    expect(applyFileView(entries).map((e) => e.name))
      .toEqual(['folder', 'file2.txt', 'file10.txt']);
  });

  it('sorts by size and modification time in both directions', () => {
    expect(applyFileView(entries, { sortKey: 'size', sortDir: 'desc' }).map((e) => e.name))
      .toEqual(['folder', 'file2.txt', 'file10.txt']);
    expect(applyFileView(entries, { sortKey: 'modified', sortDir: 'desc' }).map((e) => e.name))
      .toEqual(['folder', 'file2.txt', 'file10.txt']);
  });

  it('does not mutate the input array', () => {
    const original = [...entries];
    applyFileView(entries, { sortKey: 'size', sortDir: 'desc' });
    expect(entries).toEqual(original);
  });
});

describe('paginate', () => {
  const items = Array.from({ length: 450 }, (_, i) => i);

  it('splits items into pages and clamps an out-of-range page', () => {
    const first = paginate(items, 0, 200);
    expect(first.items).toHaveLength(200);
    expect(first.totalPages).toBe(3);

    const last = paginate(items, 99, 200);
    expect(last.page).toBe(2);
    expect(last.items).toHaveLength(50);
    expect(last.items[0]).toBe(400);
  });

  it('returns one empty page for an empty list', () => {
    const result = paginate([], 0, 200);
    expect(result.items).toEqual([]);
    expect(result.page).toBe(0);
    expect(result.totalPages).toBe(1);
  });
});
