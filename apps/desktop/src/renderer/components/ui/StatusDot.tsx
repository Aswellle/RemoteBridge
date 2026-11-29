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
  return (
    <span
      className={'inline-flex items-center gap-1.5 ' + (className || '')}
      role="status"
      aria-label={label || STATUS_LABELS[status]}
    >
      <span
        className={
          'inline-block size-1.5 shrink-0 rounded-full ' + statusClasses[status]
        }
      />
      {label && <span className="text-xs text-muted-foreground">{label}</span>}
    </span>
  );
}
