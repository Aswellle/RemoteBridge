/**
 * ConfirmDialog —— 破坏性/不可逆操作确认框
 *
 * 与 Dialog 共用同一套键盘、遮罩关闭与焦点恢复行为：
 * - 初始焦点落在取消按钮（危险操作默认安全），Escape / 点击遮罩取消；
 * - busy 时禁止关闭与重复提交，错误信息留在对话框内可重试；
 * - 关闭后焦点回到触发按钮（或 returnFocusRef 指定元素）。
 */
import { useId, useRef, type ReactNode, type RefObject } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { Button } from './Button';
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
      className="p-6"
    >
      <div className="flex items-start gap-3">
        {isDanger && (
          <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-surface-danger/15 text-danger-text">
            <AlertTriangle className="size-4" aria-hidden="true" />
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
          className="mt-4 rounded-sm bg-surface-danger/10 px-3 py-2 text-xs leading-relaxed text-danger-text"
        >
          {error}
        </p>
      )}

      <div className="mt-6 flex justify-end gap-2">
        <Button ref={cancelRef} variant="secondary" onClick={onCancel} disabled={busy}>
          {cancelLabel}
        </Button>
        <Button
          ref={confirmRef}
          variant={isDanger ? 'danger' : 'primary'}
          onClick={onConfirm}
          disabled={busy}
        >
          {busy ? (
            <>
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              {busyLabel ?? confirmLabel}
            </>
          ) : (
            confirmLabel
          )}
        </Button>
      </div>
    </Dialog>
  );
}
