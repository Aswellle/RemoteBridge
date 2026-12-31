/**
 * File Handling 设置页
 *
 * 设计规范 (Spec §29):
 * - Default download location
 * - Incoming files: 5 类别使用 compact Setting Row
 * - 保存按钮在 footer 区域
 *
 * 交互要点：
 * - 每个类别都回显**当前实际生效的完整路径**（未自定义时为平台默认路径），
 *   而不是只显示"使用默认路径"占位符——用户需要知道文件究竟存到哪。
 * - 每个类别提供一键"打开"直达该目录；提供"恢复默认"以便从自定义撤销回默认。
 */
import { FolderOpen, RotateCcw } from 'lucide-react';
import { Section, Input, Button, Divider } from '../components/ui';
import type { UploadPaths } from './types';
import { CATEGORY_LABELS } from './types';
import { SaveModelHint } from './SaveModelHint';
import { validateAbsoluteDirectoryPath } from './validation';
import type { ProtectedPathPlatform } from '@remotebridge/shared';

export interface FileHandlingSettingsProps {
  /** 当前平台（win32/darwin/linux），用于按平台系统目录黑名单校验；缺省同时覆盖 Windows 与 POSIX 规则 */
  platform?: string;
  paths: UploadPaths;
  /** 平台默认路径，用于标记"默认"状态与一键恢复 */
  defaults: UploadPaths | null;
  onPathsChange: (paths: UploadPaths) => void;
  onSelectPath: (category: keyof UploadPaths) => void;
  /** 在系统文件管理器中打开该类别的保存目录 */
  onOpenPath: (category: keyof UploadPaths) => void;
  /** 将单个类别恢复为平台默认路径 */
  onResetPath: (category: keyof UploadPaths) => void;
  isSaving: boolean;
  saveStatus: 'idle' | 'success' | 'error';
  /** 保存失败时的具体原因 */
  saveError?: string;
  /** 是否有未保存的路径改动 */
  hasDraft: boolean;
  onSave: () => void;
}

export function FileHandlingSettings({
  platform,
  paths,
  defaults,
  onPathsChange,
  onSelectPath,
  onOpenPath,
  onResetPath,
  isSaving,
  saveStatus,
  saveError,
  hasDraft,
  onSave,
}: FileHandlingSettingsProps) {
  const categories = Object.keys(CATEGORY_LABELS) as (keyof UploadPaths)[];
  const invalidCategories = categories.filter(
    (cat) => !validateAbsoluteDirectoryPath(paths[cat] ?? '', true, platform as ProtectedPathPlatform | undefined).valid,
  );
  const hasInvalidPath = invalidCategories.length > 0;

  return (
    <div>
      <header className="mb-6">
        <h1 className="text-2xl font-semibold text-foreground">文件处理</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Web 端发送的文件将按类型自动存入对应目录。下方显示当前实际使用的完整路径。
        </p>
        <SaveModelHint mode="explicit">修改后需点击「保存路径」才会生效</SaveModelHint>
      </header>

      <Section title="接收路径">
        <div className="space-y-3">
          {categories.map((cat, idx) => {
            const value = paths[cat] ?? '';
            const isDefault = !!defaults && value === defaults[cat];
            const pathCheck = validateAbsoluteDirectoryPath(value, true, platform as ProtectedPathPlatform | undefined);
            return (
              <div key={cat}>
                {idx > 0 && <Divider className="my-1" />}
                <div className="flex items-center gap-3">
                  <label
                    htmlFor={`upload-path-${cat}`}
                    className="flex w-20 shrink-0 items-center gap-1.5 text-sm text-muted-foreground"
                  >
                    {CATEGORY_LABELS[cat]}
                    {isDefault && (
                      <span
                        className="rounded-xs bg-surface-subtle px-1 py-0.5 text-[10px] leading-none text-muted-foreground"
                        title="当前使用平台默认路径"
                      >
                        默认
                      </span>
                    )}
                  </label>
                  <Input
                    id={`upload-path-${cat}`}
                    value={value}
                    onChange={(e) => onPathsChange({ ...paths, [cat]: e.target.value })}
                    placeholder={defaults?.[cat] ?? '（使用默认路径）'}
                    className="flex-1 font-mono text-xs"
                    title={value || defaults?.[cat] || ''}
                    aria-invalid={!pathCheck.valid ? true : undefined}
                    aria-describedby={!pathCheck.valid ? `upload-path-${cat}-error` : undefined}
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => onOpenPath(cat)}
                    title="在文件管理器中打开该目录"
                    aria-label={`打开${CATEGORY_LABELS[cat]}保存目录`}
                    disabled={!(value || defaults?.[cat])}
                  >
                    <FolderOpen className="size-3.5" aria-hidden="true" />
                    打开
                  </Button>
                  <Button
                    variant="icon"
                    onClick={() => onResetPath(cat)}
                    title="恢复为平台默认路径"
                    aria-label={`恢复${CATEGORY_LABELS[cat]}默认路径`}
                    disabled={isDefault}
                  >
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
                {!pathCheck.valid && (
                  <p id={`upload-path-${cat}-error`} role="alert" className="mt-1 pl-[92px] text-xs text-danger-text">
                    {CATEGORY_LABELS[cat]}：{pathCheck.error}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </Section>

      {/* 操作 */}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button variant="primary" onClick={onSave} disabled={isSaving || !hasDraft || hasInvalidPath}>
          {isSaving ? '保存中…' : '保存路径'}
        </Button>
        {hasDraft && !isSaving && saveStatus !== 'success' && (
          <span className="text-sm text-muted-foreground">有未保存的更改</span>
        )}
        {saveStatus === 'success' && (
          <span role="status" className="flex items-center gap-1 text-sm text-success">已保存</span>
        )}
        {saveStatus === 'error' && (
          <span role="alert" className="flex items-center gap-1 text-sm text-danger-text">
            保存失败，修改仍保留在草稿中：{saveError || '请稍后重试'}
          </span>
        )}
      </div>
    </div>
  );
}
