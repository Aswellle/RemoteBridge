/**
 * Settings 保存模型提示与即时保存反馈
 *
 * 两类保存模式在同一设置页内并存：
 * - instant：修改即生效并自动保存（主题、开机自启、最小化到托盘）
 * - explicit：修改后需点击「保存」/「保存路径」才会生效
 * 在分组标题下明确标注，避免用户误以为所有设置都会自动持久化。
 */
import type { ReactNode } from 'react';
import { AlertCircle, CheckCircle2, Loader2, Save, Zap } from 'lucide-react';
import { Button } from '../components/ui';

export type SaveMode = 'instant' | 'explicit';

export interface SaveModelHintProps {
  mode: SaveMode;
  children?: ReactNode;
}

export function SaveModelHint({ mode, children }: SaveModelHintProps) {
  const Icon = mode === 'instant' ? Zap : Save;
  return (
    <p className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-surface-subtle px-2.5 py-1 text-xs text-muted-foreground">
      <Icon className="size-3.5 shrink-0 text-accent-text" aria-hidden="true" />
      <span>
        {children ?? (mode === 'instant' ? '修改后立即生效并自动保存' : '修改后需手动保存才会生效')}
      </span>
    </p>
  );
}

export interface InstantFeedbackState {
  state: 'saving' | 'success' | 'error';
  message?: string;
  retry?: () => void;
}

export function InstantSaveFeedback({ feedback }: { feedback?: InstantFeedbackState | null }) {
  if (!feedback) return null;
  if (feedback.state === 'saving') {
    return (
      <p role="status" className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
        正在保存…
      </p>
    );
  }
  if (feedback.state === 'success') {
    return (
      <p role="status" className="mt-2 flex items-center gap-1.5 text-xs text-success">
        <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
        {feedback.message || '已保存并立即生效'}
      </p>
    );
  }
  return (
    <div
      role="alert"
      className="mt-2 flex flex-wrap items-center gap-2 rounded-sm border border-destructive/40 bg-surface-danger/10 px-3 py-2 text-xs text-danger-text"
    >
      <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
      <span>{feedback.message || '保存失败，已恢复原设置'}</span>
      {feedback.retry && (
        <Button variant="outline" size="sm" onClick={feedback.retry}>
          重试
        </Button>
      )}
    </div>
  );
}
