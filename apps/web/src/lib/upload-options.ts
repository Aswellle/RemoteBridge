import type { UploadCategory, UploadConflictPolicy } from '@remotebridge/shared';

/** 上传分类目录的展示名（与 Host 的配置目录一一对应） */
export const UPLOAD_CATEGORY_LABELS: Record<UploadCategory, string> = {
  images: '图片',
  videos: '视频',
  documents: '文档',
  archives: '压缩包',
  markdown: 'Markdown',
};

export const UPLOAD_CATEGORIES: UploadCategory[] = [
  'images',
  'videos',
  'documents',
  'archives',
  'markdown',
];

export const CONFLICT_POLICY_LABELS: Record<UploadConflictPolicy, string> = {
  rename: '自动重命名',
  skip: '跳过同名文件',
  overwrite: '覆盖同名文件',
};

/** 与 Host 端按文件类型归类上传目录的规则保持一致 */
export function getUploadCategoryForFile(mimeType: string, fileName: string): UploadCategory {
  if (mimeType.startsWith('image/')) return 'images';
  if (mimeType.startsWith('video/')) return 'videos';
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'].includes(ext)) return 'archives';
  return 'documents';
}
