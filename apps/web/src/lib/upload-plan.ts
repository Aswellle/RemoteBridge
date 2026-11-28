import type { UploadCategory, UploadConflictPolicy } from '@remotebridge/shared';
import type { UploadPrecheckResult } from '@/lib/upload-negotiation';

export interface UploadPlan {
  /** 实际要发送的文件（跳过策略下已排除冲突文件） */
  files: File[];
  /** 因同名而被跳过的文件 */
  skipped: File[];
  /** 目标目录；undefined 表示按文件类型自动选择 */
  targetCategory?: UploadCategory;
  conflictPolicy: UploadConflictPolicy;
}

/**
 * 根据预检结果生成发送计划：
 * - rename / overwrite：所有文件都发送，具体行为由 Host 在提交时执行
 * - skip：预检确认已存在的文件不发送；预检失败（结果为空或 error）时保守发送，
 *   由 Host 的 skip 策略兜底
 */
export function buildUploadPlan(
  files: File[],
  prechecks: Array<UploadPrecheckResult | null>,
  conflictPolicy: UploadConflictPolicy,
  targetCategory?: UploadCategory,
): UploadPlan {
  const skipped = conflictPolicy === 'skip'
    ? files.filter((_, index) => prechecks[index]?.exists === true)
    : [];

  return {
    files: files.filter((file) => !skipped.includes(file)),
    skipped,
    targetCategory,
    conflictPolicy,
  };
}
