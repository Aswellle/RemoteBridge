import { describe, it, expect, vi } from 'vitest';
import {
  buildFileEtag,
  getFileCategory,
  isPreviewableFile,
  formatFileSize,
  formatRelativeTime,
  getFileExtension,
  getFileName,
  getParentPath,
  PREVIEWABLE_TYPES,
} from '../src/file-utils';

describe('getFileCategory', () => {
  it('classifies images', () => {
    expect(getFileCategory('png')).toBe('image');
    expect(getFileCategory('JPG')).toBe('image');
    expect(getFileCategory('ico')).toBe('image');
  });

  it('classifies text/code files', () => {
    expect(getFileCategory('ts')).toBe('text');
    expect(getFileCategory('rb')).toBe('text');
    expect(getFileCategory('gitignore')).toBe('text');
  });

  it('classifies pdf', () => {
    expect(getFileCategory('pdf')).toBe('pdf');
  });

  it('returns unknown for unrecognized extensions', () => {
    expect(getFileCategory('exe')).toBe('unknown');
    expect(getFileCategory('')).toBe('unknown');
  });
});

describe('isPreviewableFile', () => {
  it('matches every category in PREVIEWABLE_TYPES', () => {
    for (const exts of Object.values(PREVIEWABLE_TYPES)) {
      for (const ext of exts) {
        expect(isPreviewableFile(ext)).toBe(true);
      }
    }
  });

  it('returns false for unknown extensions', () => {
    expect(isPreviewableFile('exe')).toBe(false);
  });
});

describe('formatFileSize', () => {
  it('formats bytes', () => {
    expect(formatFileSize(0)).toBe('0 B');
    expect(formatFileSize(1024)).toBe('1 KB');
    expect(formatFileSize(1536)).toBe('1.5 KB');
    expect(formatFileSize(1024 * 1024)).toBe('1 MB');
  });
});

describe('formatRelativeTime', () => {
  it('formats recent timestamps in Chinese relative units', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    try {
      expect(formatRelativeTime(Date.now() - 10_000)).toBe('刚刚');
      expect(formatRelativeTime(Date.now() - 5 * 60_000)).toBe('5 分钟前');
      expect(formatRelativeTime(Date.now() - 3 * 3600_000)).toBe('3 小时前');
      expect(formatRelativeTime(Date.now() - 2 * 86400_000)).toBe('2 天前');
    } finally {
      vi.useRealTimers();
    }
  });

  it('formats older timestamps as zh-CN dates', () => {
    const timestamp = Date.UTC(2023, 10, 15, 12, 0, 0);
    expect(formatRelativeTime(timestamp)).toBe(new Date(timestamp).toLocaleDateString('zh-CN'));
  });

  it('returns Invalid Date instead of throwing for non-finite timestamps', () => {
    expect(formatRelativeTime(Number.NaN)).toBe('Invalid Date');
  });
});

describe('getFileExtension', () => {
  it('extracts lowercase extension', () => {
    expect(getFileExtension('Report.PDF')).toBe('pdf');
    expect(getFileExtension('archive.tar.gz')).toBe('gz');
  });

  it('returns empty string when there is no extension', () => {
    expect(getFileExtension('README')).toBe('');
  });

  it('treats dotfiles as having an extension', () => {
    expect(getFileExtension('.gitignore')).toBe('gitignore');
  });
});

describe('getFileName / getParentPath', () => {
  it('extracts the file name from a path', () => {
    expect(getFileName('/home/user/docs/report.pdf')).toBe('report.pdf');
    expect(getFileName('C:\\Users\\test\\report.pdf')).toBe('report.pdf');
  });

  it('extracts the parent path', () => {
    expect(getParentPath('/home/user/docs/report.pdf')).toBe('/home/user/docs');
    expect(getParentPath('report.pdf')).toBeNull();
  });
});

describe('buildFileEtag', () => {
  it('combines size and millisecond mtime into a strong validator', () => {
    expect(buildFileEtag(1024, 1770000000000)).toBe('"1024-1770000000000"');
  });

  it('truncates sub-millisecond noise so unchanged files keep the same tag', () => {
    expect(buildFileEtag(1024, 1770000000000.4)).toBe(buildFileEtag(1024, 1770000000000.9));
  });

  it('changes when size or mtime changes', () => {
    const base = buildFileEtag(1024, 1770000000000);
    expect(buildFileEtag(1025, 1770000000000)).not.toBe(base);
    expect(buildFileEtag(1024, 1770000000001)).not.toBe(base);
  });
});
