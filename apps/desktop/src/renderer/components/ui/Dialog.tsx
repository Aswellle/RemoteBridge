/**
 * Dialog —— 最小可访问模态原语
 *
 * 统一约定（Desktop）：
 * - 打开时把焦点移入对话框（默认首个可聚焦元素；drawer/sheet 可用 focusContainer）；
 * - Tab / Shift+Tab 在对话框内循环，背景不可聚焦；
 * - Escape 关闭（busy 或 closeDisabled 时忽略）；
 * - 关闭或卸载后把焦点归还给触发元素或 returnFocusRef 指定的元素；
 * - 点击遮罩关闭可用 closeOnBackdrop 关闭，busy 时不响应。
 *
 * 不引入额外依赖；Upload/Preview 等带进场动画的模态可以复用 useDialogA11y。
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

export interface DialogProps {
  onClose: () => void;
  children: ReactNode;
  /** 标题元素 id；未提供时必须同时提供 ariaLabel */
  labelledBy?: string;
  ariaLabel?: string;
  describedBy?: string;
  /** 面板附加样式（默认 max-w-md、卡片表面与内边距由调用方按场景补充） */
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
}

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
      className={`fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 ${overlayClassName}`.trim()}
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
        className={`w-full max-w-md rounded-xl border border-border bg-card shadow-2xl focus:outline-hidden ${className}`.trim()}
      >
        {children}
      </div>
    </div>
  );
}
