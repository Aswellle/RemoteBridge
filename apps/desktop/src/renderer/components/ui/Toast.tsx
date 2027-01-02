/**
 * Toast —— 轻量消息通知原语
 *
 * 设计规范 (Spec §34):
 * - 成功保存 → subtle toast
 * - 连接失败 → 引导用户下一步操作（非仅显示"失败"）
 * - 不使用重型 toast 库，内联实现
 *
 * 无障碍语义：info / success / warning 使用 polite 的 role="status"，只有
 * error 这类需要立即处理的阻断性错误才使用 assertive 的 role="alert"；
 * 容器本身不再声明 live 区域，避免与子项重复播报。
 *
 * 停留时长：普通提示 8 秒自动消失；错误提示与带动作（重试/去设置）的提示
 * 必须保留到用户主动关闭——自动消失会让失败原因和补救入口悄悄错过。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { X, Info, AlertTriangle, CheckCircle2 } from 'lucide-react';

export type ToastVariant = 'info' | 'success' | 'warning' | 'error';

export interface ToastMessage {
  id: number;
  variant: ToastVariant;
  title: string;
  description?: string;
  action?: {
    label: string;
    onClick: () => void;
  };
}

/** 同屏最多保留的提示数量，超出时丢弃最早的一条 */
const MAX_TOASTS = 4;
const TOAST_DURATION_MS = 8000;

let toastId = 0;
const listeners: Array<(t: ToastMessage) => void> = [];

export function showToast(
  variant: ToastVariant,
  title: string,
  description?: string,
  action?: ToastMessage['action'],
): void {
  const msg: ToastMessage = { id: ++toastId, variant, title, description, action };
  listeners.forEach((fn) => fn(msg));
}

function toastKey(t: Pick<ToastMessage, 'variant' | 'title' | 'description'>): string {
  return `${t.variant}\u0000${t.title}\u0000${t.description ?? ''}`;
}

/** 只有普通提示才自动消失；错误与带动作的提示需用户处理 */
function isDismissible(t: Pick<ToastMessage, 'variant' | 'action'>): boolean {
  return t.variant !== 'error' && !t.action;
}

export function ToastContainer() {
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  /** 与 toasts 同步的镜像，供同一事件循环内连续触发的 showToast 合并/限流 */
  const toastsRef = useRef<ToastMessage[]>([]);
  const timersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  const clearTimer = useCallback((id: number) => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
  }, []);

  const removeToast = useCallback((id: number) => {
    clearTimer(id);
    toastsRef.current = toastsRef.current.filter((x) => x.id !== id);
    setToasts((prev) => prev.filter((x) => x.id !== id));
  }, [clearTimer]);

  const scheduleDismiss = useCallback((id: number) => {
    clearTimer(id);
    const timer = setTimeout(() => {
      timersRef.current.delete(id);
      toastsRef.current = toastsRef.current.filter((x) => x.id !== id);
      setToasts((prev) => prev.filter((x) => x.id !== id));
    }, TOAST_DURATION_MS);
    timersRef.current.set(id, timer);
  }, [clearTimer]);

  useEffect(() => {
    const handler = (t: ToastMessage) => {
      const key = toastKey(t);
      const existing = toastsRef.current.find((x) => toastKey(x) === key);
      if (existing) {
        // 重复提示合并为同一条；只有可自动消失的才重新计时
        if (isDismissible(existing)) scheduleDismiss(existing.id);
        return;
      }
      let next = [...toastsRef.current, t];
      if (next.length > MAX_TOASTS) {
        const overflow = next.length - MAX_TOASTS;
        next.slice(0, overflow).forEach((old) => clearTimer(old.id));
        next = next.slice(overflow);
      }
      toastsRef.current = next;
      setToasts(next);
      if (isDismissible(t)) scheduleDismiss(t.id);
    };
    listeners.push(handler);
    return () => {
      const idx = listeners.indexOf(handler);
      if (idx >= 0) listeners.splice(idx, 1);
      // 卸载时清掉所有计时器，避免卸载后触发状态更新
      timersRef.current.forEach((timer) => clearTimeout(timer));
      timersRef.current.clear();
    };
  }, [scheduleDismiss, clearTimer]);

  if (toasts.length === 0) return null;

  return (
    <div className="fixed bottom-6 right-6 z-50 flex flex-col gap-2" role="region" aria-label="通知">
      {toasts.map((t) => (
        <ToastItem key={t.id} toast={t} onClose={() => removeToast(t.id)} />
      ))}
    </div>
  );
}

function ToastItem({ toast, onClose }: { toast: ToastMessage; onClose: () => void }) {
  const variantStyles: Record<ToastVariant, { box: string; icon: React.ReactNode }> = {
    info: { box: 'bg-surface-raised border-accent-border/20', icon: <Info className="size-4 text-accent-text" /> },
    success: { box: 'bg-surface-raised border-success/20', icon: <CheckCircle2 className="size-4 text-success" /> },
    warning: { box: 'bg-surface-raised border-warning/20', icon: <AlertTriangle className="size-4 text-warning" /> },
    error: { box: 'bg-surface-raised border-destructive/20', icon: <AlertTriangle className="size-4 text-destructive" /> },
  };
  const v = variantStyles[toast.variant];
  const isError = toast.variant === 'error';

  return (
    <div
      className={`flex w-80 max-w-[calc(100vw-3rem)] items-start gap-3 rounded-lg border p-3 shadow-lg ${v.box}`}
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
      aria-atomic="true"
    >
      <span className="mt-0.5 shrink-0" aria-hidden="true">{v.icon}</span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-foreground">{toast.title}</p>
        {toast.description && (
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{toast.description}</p>
        )}
        {toast.action && (
          <button
            type="button"
            onClick={() => { toast.action!.onClick(); onClose(); }}
            className="mt-2 rounded-xs text-xs font-medium text-accent-text underline-offset-2 hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring"
          >
            {toast.action.label}
          </button>
        )}
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="关闭通知"
        className="inline-flex size-7 shrink-0 -m-1 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring"
      >
        <X className="size-4" aria-hidden="true" />
      </button>
    </div>
  );
}
