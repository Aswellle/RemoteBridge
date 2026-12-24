/**
 * StatusDot —— 统一状态指示灯原语
 *
 * 设计规范 (Spec §16):
 * - 在线圆点约 6px（克制）
 * - 5 种状态: online / offline / connecting / warning / error
 */

export type Status = 'online' | 'offline' | 'connecting' | 'warning' | 'error';

export interface StatusDotProps {
  status: Status;
  label?: string;
  className?: string;
}

const statusClasses: Record<Status, string> = {
  online: 'bg-success',
  offline: 'bg-muted-foreground/40',
  connecting: 'bg-warning animate-pulse',
  warning: 'bg-warning',
  error: 'bg-destructive',
};


const STATUS_LABELS: Record<string, string> = {
  online: '在线',
  offline: '离线',
  connecting: '连接中',
  warning: '警告',
  error: '错误',
};


export function StatusDot({ status, label, className = '' }: StatusDotProps) {
  // 不设 role="status"：列表中多个状态点若都是 live region，每次刷新会被逐个重复播报。
  // 状态由可见 label 文本（无 label 时由 sr-only 文本）表达，圆点本身对读屏隐藏。
  return (
    <span className={'inline-flex items-center gap-1.5 ' + (className || '')}>
      <span
        aria-hidden="true"
        className={
          'inline-block size-1.5 shrink-0 rounded-full ' + statusClasses[status]
        }
      />
      {label
        ? <span className="text-xs text-muted-foreground">{label}</span>
        : <span className="sr-only">{STATUS_LABELS[status]}</span>}
    </span>
  );
}
