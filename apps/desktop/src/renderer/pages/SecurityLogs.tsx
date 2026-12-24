import { useState, useEffect, useCallback, useRef } from 'react';
import { Loader2, ClipboardList, AlertCircle, RefreshCw } from 'lucide-react';
import { EVENT_TYPE_LABELS } from '@remotebridge/shared';
import { PageHeader, Input, Button, Badge, EmptyState } from '../components/ui';
import type { BadgeTone } from '../components/ui';

/** 客户端 ID 输入防抖：停止输入 300ms 后才发起查询 */
const FILTER_DEBOUNCE_MS = 300;

// ===== 事件类型 → Badge tone（Spec §18: 统一 Badge，浅色 capsule）=====
const EVENT_TYPE_TONES: Record<string, BadgeTone> = {
  AUTH_FAIL: 'danger',
  BLOCKED_PATH: 'danger',
  REVOKE: 'warning',
  PIN_EXPIRED: 'neutral',
  SESSION_CREATED: 'success',
  ACCESS_DOWNLOAD: 'info',
  ACCESS_PREVIEW: 'info',
  ACCESS: 'info',
};

// ===== 安全日志条目类型 =====
interface SecurityLogEntry {
  id: string;
  hostId: string | null;
  clientId: string | null;
  eventType: string;
  detail: string | null;
  ipAddress: string | null;
  createdAt: number;
}

// ===== 分页数据 =====
interface PagedResult {
  logs: SecurityLogEntry[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

interface SecurityLogsProps {
  onConfigureRelay?: () => void;
}

export default function SecurityLogs({ onConfigureRelay }: SecurityLogsProps) {
  const [logs, setLogs] = useState<SecurityLogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize] = useState(20);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // 筛选条件：事件类型立即生效；客户端 ID 输入先防抖，再提交为 appliedClientId
  const [filterEventType, setFilterEventType] = useState('');
  const [filterClientId, setFilterClientId] = useState('');
  const [appliedClientId, setAppliedClientId] = useState('');
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestIdRef = useRef(0);

  // 卸载时清理未触发的防抖定时器
  useEffect(() => () => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const handleClientIdChange = useCallback((value: string) => {
    setFilterClientId(value);
    if (debounceTimerRef.current !== null) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      const next = value.trim();
      setAppliedClientId((prev) => (prev === next ? prev : next));
    }, FILTER_DEBOUNCE_MS);
  }, []);

  // 获取安全日志
  const fetchLogs = useCallback(async (currentPage: number) => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(null);

    try {
      // 必须经主进程 IPC 访问 Relay：file:// 页面里相对路径 fetch 解析成
      // file:///api/... 直接 Failed to fetch，绝对地址又会被 CORS 拦截
      const result = await window.electronAPI.getSecurityLogs({
        page: currentPage,
        pageSize,
        eventType: filterEventType || undefined,
        clientId: appliedClientId || undefined,
      });

      // 只采纳最后一次请求的响应，避免慢的旧查询覆盖新筛选结果
      if (requestId !== requestIdRef.current) return;

      if (result.success && result.data) {
        // 主进程已解出分页负载；此处再兜一层 Array 判断：渲染层直接读 logs.length，
        // 一旦拿到非数组会把整个界面炸成错误边界（曾因多解一层信封导致白屏）
        const data = result.data as PagedResult;
        const logs = Array.isArray(data.logs) ? data.logs : [];
        setLogs(logs);
        setTotal(typeof data.total === 'number' ? data.total : logs.length);
        setTotalPages(typeof data.totalPages === 'number' ? data.totalPages : 1);
        setPage(typeof data.page === 'number' ? data.page : currentPage);
      } else {
        throw new Error(result.error || '查询失败');
      }
    } catch (err: any) {
      if (requestId !== requestIdRef.current) return;
      setError(err?.message || String(err));
      console.error('获取安全日志失败:', err);
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, [pageSize, filterEventType, appliedClientId]);

  // 初始加载和筛选变化时回到第一页重新获取
  useEffect(() => {
    setPage(1);
    void fetchLogs(1);
  }, [fetchLogs]);

  // 手动刷新/重试：立即应用当前输入框中的客户端 ID，再按筛选条件从第一页查询
  const refreshWithCurrentFilters = useCallback(() => {
    const nextClientId = filterClientId.trim();
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (nextClientId !== appliedClientId) {
      // appliedClientId 变化会触发上方 effect 从第一页查询，避免重复请求
      setAppliedClientId(nextClientId);
      return;
    }
    void fetchLogs(1);
  }, [filterClientId, appliedClientId, fetchLogs]);

  // 格式化时间戳
  const formatTimestamp = (timestamp: number): string => {
    try {
      const date = new Date(timestamp * 1000);
      return date.toLocaleString('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch {
      return String(timestamp);
    }
  };

  // 把 detail JSON 里的字段名与常见原因码翻成可读中文，避免普通用户面对英文枚举
  const parseDetail = (detail: string | null): string => {
    if (!detail) return '-';
    const KEY_LABELS: Record<string, string> = {
      path: '路径', reason: '原因', action: '操作', clientLabel: '设备',
      sessionId: '会话', status: '状态', category: '类别', code: '错误码',
    };
    const REASON_LABELS: Record<string, string> = {
      'system dir': '系统保护目录',
      'not in whitelist': '不在共享白名单内',
      'outside whitelist': '超出共享目录范围',
      'symlink': '符号链接指向共享范围外',
      'readonly': '只读目录禁止下载',
    };
    try {
      const obj = JSON.parse(detail);
      if (!obj || typeof obj !== 'object') return detail;
      return Object.entries(obj)
        .map(([k, v]) => {
          const label = KEY_LABELS[k] || k;
          const text = k === 'reason' && typeof v === 'string' && REASON_LABELS[v] ? REASON_LABELS[v] : String(v);
          return `${label}：${text}`;
        })
        .join('，');
    } catch {
      return detail;
    }
  };

  return (
    <div className="p-8">
      <PageHeader title="安全审计日志" />

      {/* 筛选栏 */}
      <div className="mb-4 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <label
              htmlFor="security-logs-event-type"
              className="whitespace-nowrap text-sm text-muted-foreground"
            >
              事件类型<span aria-hidden="true">:</span>
            </label>
            <select
              id="security-logs-event-type"
              value={filterEventType}
              onChange={(e) => setFilterEventType(e.target.value)}
              className="h-9 rounded-sm border border-transparent bg-surface-subtle px-3 text-sm focus:border-accent-border/30 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring"
            >
              <option value="">全部</option>
              {Object.entries(EVENT_TYPE_LABELS).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-2">
            <label
              htmlFor="security-logs-client-id"
              className="whitespace-nowrap text-sm text-muted-foreground"
            >
              客户端 ID<span aria-hidden="true">:</span>
            </label>
            <Input
              id="security-logs-client-id"
              value={filterClientId}
              onChange={(e) => handleClientIdChange(e.target.value)}
              placeholder="输入完整客户端 ID"
              aria-describedby="security-logs-client-id-hint"
              className="w-44"
            />
            <span id="security-logs-client-id-hint" className="sr-only">
              按完整客户端 ID 精确筛选
            </span>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <span className="whitespace-nowrap text-sm text-muted-foreground tabular-nums">
            共 {total} 条记录
          </span>
          <Button variant="secondary" onClick={refreshWithCurrentFilters}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新
          </Button>
        </div>
      </div>
      {error && (
        <div
          role="alert"
          className="mb-4 flex items-start justify-between gap-3 rounded-sm bg-surface-warning/10 px-3 py-2"
        >
          <div className="flex items-start gap-2 min-w-0">
            <AlertCircle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-sm text-foreground">{error}</p>
              {(error.includes('无法连接到 Relay') || error.includes('中继服务器') || error.includes('无法连接到中继')) && (
                <p className="mt-1 text-xs text-muted-foreground">
                  请先启动本地 Relay 服务器，或在设置中配置远程服务器地址
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {(error.includes('无法连接到 Relay') || error.includes('中继服务器') || error.includes('无法连接到中继')) && onConfigureRelay && (
              <Button variant="ghost" onClick={onConfigureRelay}>
                配置中继
              </Button>
            )}
            <Button variant="secondary" onClick={refreshWithCurrentFilters}>
              <RefreshCw className="size-3" aria-hidden="true" />
              重试
            </Button>
          </div>
        </div>
      )}

      {/* 日志表格 */}
      <div className="bg-surface-raised rounded-lg overflow-hidden">
        {loading ? (
          <div role="status" className="flex items-center justify-center py-12">
            <Loader2 className="mr-3 size-6 animate-spin text-accent-solid" aria-hidden="true" />
            <span className="text-muted-foreground">加载中…</span>
          </div>
        ) : logs.length === 0 ? (
          error ? (
            <EmptyState
              icon={<AlertCircle aria-hidden="true" />}
              title="未能加载安全日志"
              description="点击上方「重试」重新查询；筛选条件已保留"
            />
          ) : (
            <EmptyState
              icon={<ClipboardList aria-hidden="true" />}
              title="暂无安全日志"
              description="安全事件发生后会自动记录到此处"
            />
          )
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm" aria-label="安全日志">
              <thead>
                <tr className="border-b border-border/60 text-muted-foreground text-left">
                  <th className="px-4 py-3 font-medium">时间</th>
                  <th className="px-4 py-3 font-medium">事件类型</th>
                  <th className="px-4 py-3 font-medium">客户端 ID</th>
                  <th className="px-4 py-3 font-medium">IP 地址</th>
                  <th className="px-4 py-3 font-medium">详情</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((log) => (
                  <tr key={log.id} className="border-b border-border/60 hover:bg-surface-hover transition-colors">
                    <td className="px-4 py-3 text-foreground whitespace-nowrap tabular-nums">
                      {formatTimestamp(log.createdAt)}
                    </td>
                    <td className="px-4 py-3">
                      <Badge tone={EVENT_TYPE_TONES[log.eventType] || 'neutral'}>
                        {EVENT_TYPE_LABELS[log.eventType as keyof typeof EVENT_TYPE_LABELS] || log.eventType}
                      </Badge>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-muted-foreground">
                      {log.clientId ? (
                        <span title={log.clientId}>{log.clientId.slice(0, 8)}…</span>
                      ) : (
                        '-'
                      )}
                    </td>
                    <td className="px-4 py-3 text-foreground font-mono text-xs">
                      {log.ipAddress || '-'}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground text-xs max-w-xs truncate" title={log.detail || ''}>
                      {parseDetail(log.detail)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 分页控件 */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between mt-4">
          <span className="text-sm text-muted-foreground tabular-nums">
            第 {page} / {totalPages} 页
          </span>
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={() => fetchLogs(1)} disabled={page <= 1}>首页</Button>
            <Button variant="secondary" onClick={() => fetchLogs(page - 1)} disabled={page <= 1}>上一页</Button>
            <Button variant="secondary" onClick={() => fetchLogs(page + 1)} disabled={page >= totalPages}>下一页</Button>
            <Button variant="secondary" onClick={() => fetchLogs(totalPages)} disabled={page >= totalPages}>末页</Button>
          </div>
        </div>
      )}
    </div>
  );
}
