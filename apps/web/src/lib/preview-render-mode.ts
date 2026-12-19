/**
 * 预览渲染位置
 *
 * 弹窗（`FilePreview`）与独立预览页（`/preview`）共用同一份文件类别，
 * 但并非所有类别都适合在弹窗里内联渲染：视频播放器、分页表格、长文档
 * 查看器都按整页尺寸设计。把它们塞进 90vh 的模态里只能得到一块空白，
 * 所以这里显式区分「弹窗内联」与「整页预览」两类。
 */

import type { FileCategory } from '@remotebridge/shared';

/** 弹窗内能内联渲染的类别（图片与文本/代码） */
export const INLINE_PREVIEW_CATEGORIES: readonly FileCategory[] = ['image', 'text'];

/** 只能在独立预览页渲染的类别 */
export const FULL_PAGE_PREVIEW_CATEGORIES: readonly FileCategory[] = [
  'video',
  'pdf',
  'spreadsheet',
  'document',
];

/** 该类别能否在弹窗里内联渲染 */
export function isInlinePreviewCategory(category: FileCategory): boolean {
  return INLINE_PREVIEW_CATEGORIES.includes(category);
}

/**
 * 该类别需要整页预览。
 *
 * `unknown` 返回 false：未知类型交给 `UnsupportedViewer`，不需要打开新页面。
 */
export function requiresFullPagePreview(category: FileCategory): boolean {
  return FULL_PAGE_PREVIEW_CATEGORIES.includes(category);
}
