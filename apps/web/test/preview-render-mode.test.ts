import { describe, it, expect } from 'vitest';
import {
  INLINE_PREVIEW_CATEGORIES,
  FULL_PAGE_PREVIEW_CATEGORIES,
  isInlinePreviewCategory,
  requiresFullPagePreview,
} from '../src/lib/preview-render-mode';
import type { FileCategory } from '@remotebridge/shared';

/**
 * 预览渲染位置的分流。
 *
 * 弹窗内内联渲染图片、文本与视频；表格、文档需要整页查看器。两边必须
 * 覆盖 FileCategory 的每个取值且互不重叠——漏一个取值就会让该类别在弹窗里
 * 落到「既不内联也不引导」的空白分支。
 */
const ALL_CATEGORIES: FileCategory[] = [
  'image', 'text', 'pdf', 'video', 'spreadsheet', 'document', 'unknown',
];

describe('preview render mode', () => {
  it('covers every previewable FileCategory exactly once across both lists', () => {
    const combined = [...INLINE_PREVIEW_CATEGORIES, ...FULL_PAGE_PREVIEW_CATEGORIES];
    expect(new Set(combined).size).toBe(combined.length);
    // unknown 不进这两张表：它由 UnsupportedViewer 承接，既不必内联也不必整页
    expect([...combined].sort()).toEqual(ALL_CATEGORIES.filter((c) => c !== 'unknown').sort());
  });

  it('classifies inline categories', () => {
    expect(isInlinePreviewCategory('image')).toBe(true);
    expect(isInlinePreviewCategory('text')).toBe(true);
    expect(isInlinePreviewCategory('video')).toBe(true);
  });

  it('sends pdf, spreadsheet and document to a full page', () => {
    for (const category of ['pdf', 'spreadsheet', 'document'] as const) {
      expect(requiresFullPagePreview(category)).toBe(true);
    }
    expect(requiresFullPagePreview('video')).toBe(false);
  });

  it('does not treat unknown as a full-page preview', () => {
    expect(requiresFullPagePreview('unknown')).toBe(false);
    expect(isInlinePreviewCategory('unknown')).toBe(false);
  });
});
