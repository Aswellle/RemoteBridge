'use client';

/**
 * Dialog —— 最小可访问模态原语（Web）
 *
 * 统一约定：
 * - 打开时把焦点移入对话框（默认首个可聚焦元素；可用 focusContainer 聚焦容器本身）；
 * - Tab / Shift+Tab 在对话框内循环；
 * - Escape 关闭（busy 时忽略），点击遮罩关闭可由 closeOnBackdrop 控制；
 * - 关闭或卸载后把焦点归还给 returnFocusRef 或打开前的 activeElement。
 *
 * 不引入额外依赖；需要进场动画的模态（UploadDialog / FilePreview / 抽屉）复用 useDialogA11y。
 */
import { useEffect, useRef, type ReactNode, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function isElementVisible(el: HTMLElement): boolean {
  if (el.hidden) return false;
  let node: HTMLElement | null = el;
  while (node) {
    if (node.hidden) return false;
    const style = window.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    node = node.parentElement;
  }
  return true;
}

export function getDialogFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute('disabled') && isElementVisible(el),
  );
}

export interface DialogA11yOptions {
  /** 模态是否打开；为 false 时不启用焦点陷阱与键盘监听 */
  open: boolean;
  /** 对话框容器（焦点陷阱范围） */
  containerRef: RefObject<HTMLElement | null>;
  /** Escape 请求关闭；调用方负责把 open 置 false */
  onClose: () => void;
  /** 打开后优先聚焦的元素；缺省聚焦首个可聚焦元素 */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** 关闭后归还焦点的元素；缺省归还给打开前的 activeElement */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** 为 true 时忽略 Escape（例如提交中） */
  closeDisabled?: boolean;
  /** 为 true 时初始焦点落在容器本身（drawer/sheet 模式） */
  focusContainer?: boolean;
}

export function useDialogA11y({
  open,
  containerRef,
  onClose,
  initialFocusRef,
  returnFocusRef,
  closeDisabled = false,
  focusContainer = false,
}: DialogA11yOptions): void {
  const onCloseRef = useRef(onClose);
  const closeDisabledRef = useRef(closeDisabled);

  useEffect(() => {
    onCloseRef.current = onClose;
    closeDisabledRef.current = closeDisabled;
  });

  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    if (!container) return;

    const previouslyFocused = (document.activeElement as HTMLElement | null) ?? null;
    const returnTarget = returnFocusRef?.current ?? null;
    const targets = getDialogFocusableElements(container);
    const target = focusContainer
      ? container
      : initialFocusRef?.current ?? targets[0] ?? container;
    target?.focus?.();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (closeDisabledRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;

      const currentNode = containerRef.current;
      if (!currentNode) return;
      const items = getDialogFocusableElements(currentNode);
      if (items.length === 0) {
        event.preventDefault();
        currentNode.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const activeIsItem =
        active !== null && active !== currentNode && currentNode.contains(active);
      if (!activeIsItem) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const restoreTarget = returnTarget ?? previouslyFocused;
      if (restoreTarget && restoreTarget.isConnected) {
        restoreTarget.focus?.();
      }
    };
  }, [open, containerRef, initialFocusRef, returnFocusRef, focusContainer]);
}

export type DialogProps = ({
  labelledBy: string;
  ariaLabel?: string;
} | {
  ariaLabel: string;
  labelledBy?: string;
}) & {
  onClose: () => void;
  children: ReactNode;
  /** 标题元素 id 或 ariaLabel 至少提供一个（由类型层面强制可访问名称） */
  describedBy?: string;
  /** 面板附加样式 */
  className?: string;
  overlayClassName?: string;
  /** 点击遮罩是否关闭，默认 true */
  closeOnBackdrop?: boolean;
  /** busy 时阻止 Escape 与遮罩关闭，但保持焦点圈 */
  busy?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** 初始焦点落在容器本身而非首个可聚焦元素（drawer/sheet 模式） */
  focusContainer?: boolean;
};

export function Dialog({
  onClose,
  children,
  labelledBy,
  ariaLabel,
  describedBy,
  className = '',
  overlayClassName = '',
  closeOnBackdrop = true,
  busy = false,
  initialFocusRef,
  returnFocusRef,
  focusContainer = false,
}: DialogProps) {
  const panelRef = useRef<HTMLDivElement>(null);

  useDialogA11y({
    open: true,
    containerRef: panelRef,
    onClose,
    initialFocusRef,
    returnFocusRef,
    closeDisabled: busy,
    focusContainer,
  });

  return (
    <div
      className={`fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4 ${overlayClassName}`.trim()}
      onMouseDown={(event) => {
        if (!closeOnBackdrop || busy) return;
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-label={ariaLabel}
        aria-describedby={describedBy}
        tabIndex={-1}
        className={`bg-background rounded-2xl shadow-2xl w-full max-w-md max-h-[90dvh] flex flex-col overflow-hidden focus:outline-hidden ${className}`.trim()}
      >
        {children}
      </div>
    </div>
  );
}
