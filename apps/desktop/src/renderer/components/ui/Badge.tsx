/**
 * Badge —— 统一状态标签原语
 *
 * 设计规范 (Spec §14):
 * - semantic color 仅表示状态，不作装饰
 * - Success=green / Warning=amber / Danger=red / Info=brand blue / Neutral=gray
 * - 操作类型使用唯一可识别颜色：list=cyan / download=purple / upload=sky / delete=rose
 */
import type { HTMLAttributes, ReactNode } from 'react';

export type BadgeTone =
  | 'neutral'
  | 'info'
  | 'success'
  | 'warning'
  | 'danger'
  | 'list'
  | 'download'
  | 'upload'
  | 'delete';

export interface BadgeProps extends Omit<HTMLAttributes<HTMLSpanElement>, 'children'> {
  tone?: BadgeTone;
  children: ReactNode;
  className?: string;
}

const toneClasses: Record<BadgeTone, string> = {
  neutral: 'bg-surface-subtle text-muted-foreground',
  info: 'bg-accent-surface/10 text-accent-text',
  success: 'bg-surface-success/10 text-success',
  warning: 'bg-surface-warning/10 text-warning',
  // 10% 红底上 text-destructive 在暗色仅 3.73:1，文字色改用 danger-text（5.50:1）
  danger: 'bg-surface-danger/10 text-danger-text',
  // 12px 文本需 ≥4.5:1：亮色文字用 700 档（cyan/sky-500 仅 ≈2.4-2.8:1），
  // dark 为 400 档（变体已绑定应用主题的 .light 机制）
  list: 'bg-cyan-500/10 text-cyan-700 dark:text-cyan-400',
  download: 'bg-violet-500/10 text-violet-700 dark:text-violet-400',
  upload: 'bg-sky-500/10 text-sky-700 dark:text-sky-400',
  delete: 'bg-rose-500/10 text-rose-700 dark:text-rose-400',
};

export function Badge({ tone = 'neutral', children, className = '', ...rest }: BadgeProps) {
  return (
    <span
      {...rest}
      className={
        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ' +
        toneClasses[tone] +
        (className ? ' ' + className : '')
      }
    >
      {children}
    </span>
  );
}
