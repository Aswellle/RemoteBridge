'use client';

/**
 * ConfirmDialog —— 破坏性/不可逆操作确认框（Web）
 *
 * - 初始焦点落在取消按钮（危险操作默认安全），Escape / 点击遮罩取消；
 * - busy 时禁止关闭与重复提交，错误留在对话框内可重试；
 * - 关闭后焦点回到触发按钮（或 returnFocusRef 指定元素）。
 */
import { useId, useRef, type ReactNode, type RefObject } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { Dialog } from './Dialog';

export interface ConfirmDialogProps {
  title: string;
  description: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: 'default' | 'danger';
  busy?: boolean;
  busyLabel?: string;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}

export function ConfirmDialog({
  title,
  description,
  confirmLabel,
  cancelLabel = '取消',
  tone = 'default',
  busy = false,
  busyLabel,
  error,
  onConfirm,
  onCancel,
  returnFocusRef,
}: ConfirmDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const isDanger = tone === 'danger';

  return (
    <Dialog
      onClose={onCancel}
      labelledBy={titleId}
      describedBy={descriptionId}
      busy={busy}
      initialFocusRef={isDanger ? cancelRef : confirmRef}
      returnFocusRef={returnFocusRef}
      className="p-5 sm:p-6"
    >
      <div className="flex items-start gap-3">
        {isDanger && (
          <div className="flex w-9 h-9 shrink-0 items-center justify-center rounded-full bg-destructive/10 text-danger-text">
            <AlertTriangle className="w-4 h-4" aria-hidden="true" />
          </div>
        )}
        <div className="min-w-0 flex-1">
          <h2 id={titleId} className="text-base font-semibold text-foreground">
            {title}
          </h2>
          <div id={descriptionId} className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
            {description}
          </div>
        </div>
      </div>

      {error && (
        <p
          role="alert"
          className="mt-4 rounded-lg bg-destructive/10 px-3 py-2 text-xs leading-relaxed text-danger-text"
        >
          {error}
        </p>
      )}

      <div className="mt-6 flex justify-end gap-2">
        <button
          ref={cancelRef}
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="px-4 py-2 bg-secondary hover:bg-secondary/80 disabled:opacity-50 disabled:cursor-not-allowed text-foreground text-sm rounded-lg transition-colors"
        >
          {cancelLabel}
        </button>
        <button
          ref={confirmRef}
          type="button"
          onClick={onConfirm}
          disabled={busy}
          className={`flex items-center gap-1.5 px-4 py-2 disabled:opacity-60 disabled:cursor-not-allowed text-sm font-medium rounded-lg transition-colors ${
            isDanger
              ? 'bg-destructive hover:bg-destructive/90 text-destructive-foreground'
              : 'bg-primary hover:bg-primary/90 text-primary-foreground'
          }`}
        >
          {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
          {busy ? (busyLabel ?? confirmLabel) : confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}
