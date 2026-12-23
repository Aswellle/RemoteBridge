/**
 * 预览渲染位置
 *
 * 弹窗（`FilePreview`）与独立预览页（`/preview`）共用同一份文件类别，
 * 但并非所有类别都适合在弹窗里内联渲染：分页表格与长文档查看器按整页
 * 尺寸设计，塞进 90vh 的模态里只能得到一块空白。视频在弹窗内以受限
 * 高度的内联播放器呈现（与独立预览页共用 `VideoViewer`），因此归入内联。
 * 这里显式区分「弹窗内联」与「整页预览」两类。
 */

import type { FileCategory } from '@remotebridge/shared';

/** 弹窗内能内联渲染的类别（图片、文本/代码与视频） */
export const INLINE_PREVIEW_CATEGORIES: readonly FileCategory[] = ['image', 'text', 'video'];

/** 只能在独立预览页渲染的类别 */
export const FULL_PAGE_PREVIEW_CATEGORIES: readonly FileCategory[] = [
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
