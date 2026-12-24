'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useAppStore } from '@/store/app-store';
import api from '@/lib/api';
import { ShieldCheck, Loader2, AlertTriangle } from 'lucide-react';
import NotConnected from '@/components/ui/NotConnected';
import { EVENT_TYPE_LABELS, EVENT_TYPE_COLORS } from '@remotebridge/shared';
import { logger } from '@/lib/logger';

/** 客户端 ID 输入防抖：停止输入 300ms 后才发起查询 */
const FILTER_DEBOUNCE_MS = 300;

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

export default function SecurityPage() {
  const connectionStatus = useAppStore((s) => s.connectionStatus);
  const hostOnline = useAppStore((s) => s.hostInfo?.online ?? null);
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
      const params: Record<string, string | number> = {
        page: currentPage,
        pageSize,
      };

      if (filterEventType) params.eventType = filterEventType;
      if (appliedClientId) params.clientId = appliedClientId;

      const response = await api.get('/security-logs', { params });

      // 只采纳最后一次请求的响应，避免慢的旧查询覆盖新筛选结果
      if (requestId !== requestIdRef.current) return;

      const result = response.data;

      if (result.success && result.data) {
        const data: PagedResult = result.data;
        setLogs(data.logs);
        setTotal(data.total);
        setTotalPages(data.totalPages);
        setPage(data.page);
      } else {
        throw new Error(result.error?.message || '查询失败');
      }
    } catch (err: any) {
      if (requestId !== requestIdRef.current) return;
      const raw = err.response?.data?.error?.message || err.message || '';
      const status = err.response?.status;
      const msg = status === 403
        ? '当前会话无权查看安全日志或会话已被撤销，请重新连接'
        : status === 401
          ? '登录凭证已过期，正在尝试刷新，请稍后重试'
          : !err.response || err.code === 'ERR_NETWORK' || raw === 'Network Error'
            ? '无法连接到服务器，请检查网络连接后重试'
            : (raw && !/^[\x00-\x7F]+$/.test(raw) ? raw : '查询安全日志失败，请稍后重试');
      setError(msg);
      logger.error('获取安全日志失败:', err);
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, [pageSize, filterEventType, appliedClientId]);

  // 初始加载和筛选变化时重新获取
  useEffect(() => {
    if (connectionStatus === 'connected') {
      fetchLogs(1);
    }
  }, [fetchLogs, connectionStatus]);

  // 手动刷新：立即应用当前输入框中的客户端 ID，再按筛选条件从第一页查询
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

  const hasActiveFilter = Boolean(filterEventType || appliedClientId);

  const clearFilters = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    setFilterEventType('');
    setFilterClientId('');
    setAppliedClientId('');
  }, []);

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

  // 解析 detail JSON
  const parseDetail = (detail: string | null): string => {
    if (!detail) return '-';
    try {
      const obj = JSON.parse(detail);
      return Object.entries(obj)
        .map(([k, v]) => `${k}: ${v}`)
        .join(', ');
    } catch {
      return detail;
    }
  };

  if (connectionStatus !== 'connected' || hostOnline === false) {
    return <NotConnected icon={ShieldCheck} description="连接后可查看远程主机的安全审计日志" />;
  }

  return (
    <div className="px-4 sm:px-6 lg:px-8 py-6">
      <h1 className="text-2xl font-semibold mb-6">安全审计日志</h1>

      {/* 筛选栏 */}
    <div className="bg-card rounded-lg p-5 mb-6 flex flex-wrap gap-4 items-center">
        <div>
          <label htmlFor="filter-event-type" className="text-sm text-muted-foreground mr-2">事件类型：</label>
          <select
            id="filter-event-type"
            value={filterEventType}
            onChange={(e) => setFilterEventType(e.target.value)}
            className="px-3 py-1.5 bg-secondary border border-border rounded-lg text-base sm:text-sm pointer-coarse:min-h-[44px]"
          >
            <option value="">全部</option>
            {Object.entries(EVENT_TYPE_LABELS).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor="filter-client-id" className="text-sm text-muted-foreground mr-2">客户端 ID：</label>
          <input
            id="filter-client-id"
            type="text"
            value={filterClientId}
            onChange={(e) => handleClientIdChange(e.target.value)}
            placeholder="筛选客户端"
            className="px-3 py-1.5 bg-secondary border border-border rounded-lg text-base sm:text-sm w-48 pointer-coarse:min-h-[44px]"
          />
        </div>
        <button
          onClick={refreshWithCurrentFilters}
          className="px-4 py-1.5 bg-primary hover:bg-primary/90 text-primary-foreground text-sm rounded-lg transition-colors pointer-coarse:min-h-[44px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          刷新
        </button>

        <span className="text-sm text-muted-foreground ml-auto tabular-nums">
          共 {total} 条记录
        </span>
      </div>

      {/* 错误提示（带重试入口） */}
      {error && (
        <div role="alert" className="bg-destructive/10 border border-destructive/50 rounded-lg p-4 mb-6 text-danger-text flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => fetchLogs(page)}
            className="inline-flex min-h-[36px] items-center justify-center rounded-md border border-border bg-card px-3 text-sm font-medium text-foreground transition-colors hover:bg-secondary pointer-coarse:min-h-[44px]"
          >
            重试加载
          </button>
        </div>
      )}

      {/* 日志表格 */}
      <div className="bg-card rounded-lg border border-border overflow-hidden">
        {loading ? (
          <div role="status" className="flex items-center justify-center py-12">
            <Loader2 className="animate-spin h-8 w-8 text-accent-text mr-3" aria-hidden="true" />
            <span className="text-muted-foreground">加载中…</span>
          </div>
        ) : error && logs.length === 0 ? (
          <div className="py-12 text-center text-muted-foreground">
            <AlertTriangle className="w-10 h-10 mx-auto mb-2 text-muted-foreground" aria-hidden="true" />
            <p className="text-foreground font-medium">未能加载安全日志</p>
            <p className="text-sm mt-1">点击上方「重试加载」重新获取，网络恢复后数据会正常显示。</p>
          </div>
        ) : logs.length === 0 ? (
          <div className="text-center text-muted-foreground py-12">
            <ShieldCheck className="w-10 h-10 mx-auto mb-2 text-muted-foreground" aria-hidden="true" />
            {hasActiveFilter ? (
              <>
                <p>没有符合筛选条件的日志</p>
                <p className="text-sm mt-1 text-muted-foreground">调整事件类型或客户端 ID，或清除筛选后查看全部记录</p>
                <button
                  type="button"
                  onClick={clearFilters}
                  className="mt-4 px-4 py-1.5 bg-secondary hover:bg-secondary/80 text-foreground text-sm rounded-lg transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px]"
                >
                  清除筛选条件
                </button>
              </>
            ) : (
              <>
                <p>暂无安全日志</p>
                <p className="text-sm mt-1 text-muted-foreground">安全事件将在此显示</p>
              </>
            )}
          </div>
        ) : (
          <>
            {/* 移动端卡片列表：五列表格在窄屏会被挤压到「事件类型」逐字竖排且必须横向滚动 */}
            <ul className="divide-y divide-border/50 md:hidden">
              {logs.map((log) => (
                <li key={log.id} className="px-4 py-3 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className={`inline-block shrink-0 whitespace-nowrap rounded px-2 py-0.5 text-xs font-medium ${EVENT_TYPE_COLORS[log.eventType as keyof typeof EVENT_TYPE_COLORS] || 'text-muted-foreground bg-muted/10'}`}
                    >
                      {EVENT_TYPE_LABELS[log.eventType as keyof typeof EVENT_TYPE_LABELS] || log.eventType}
                    </span>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {formatTimestamp(log.createdAt)}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs text-muted-foreground">
                    <span>
                      客户端 <span className="text-foreground" title={log.clientId || ''}>{log.clientId ? `${log.clientId.slice(0, 8)}…` : '-'}</span>
                    </span>
                    <span>
                      IP <span className="text-foreground">{log.ipAddress || '-'}</span>
                    </span>
                  </div>
                  <p className="break-words text-xs text-muted-foreground">{parseDetail(log.detail)}</p>
                </li>
              ))}
            </ul>

            {/* 桌面端表格 */}
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-muted-foreground text-left">
                    <th className="px-4 py-3 font-medium">时间</th>
                    <th className="px-4 py-3 font-medium">事件类型</th>
                    <th className="px-4 py-3 font-medium">客户端 ID</th>
                    <th className="px-4 py-3 font-medium">IP 地址</th>
                    <th className="px-4 py-3 font-medium">详情</th>
                  </tr>
                </thead>
                <tbody>
                  {logs.map((log) => (
                    <tr key={log.id} className="border-b border-border/50 hover:bg-secondary/30 transition-colors">
                      <td className="px-4 py-3 text-foreground whitespace-nowrap">
                        {formatTimestamp(log.createdAt)}
                      </td>
                      <td className="px-4 py-3">
                        <span className={`inline-block whitespace-nowrap px-2 py-0.5 rounded text-xs font-medium ${EVENT_TYPE_COLORS[log.eventType as keyof typeof EVENT_TYPE_COLORS] || 'text-muted-foreground bg-muted/10'}`}>
                          {EVENT_TYPE_LABELS[log.eventType as keyof typeof EVENT_TYPE_LABELS] || log.eventType}
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-muted-foreground whitespace-nowrap">
                        {log.clientId ? (
                          <span title={log.clientId}>{log.clientId.slice(0, 8)}…</span>
                        ) : (
                          '-'
                        )}
                      </td>
                      <td className="px-4 py-3 text-foreground font-mono text-xs whitespace-nowrap">
                        {log.ipAddress || '-'}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground text-xs max-w-xs">
                        <span className="line-clamp-2 block" title={log.detail || ''}>{parseDetail(log.detail)}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* 分页控件 */}
      {totalPages > 1 && (
        <div className="flex flex-wrap items-center justify-between gap-3 mt-4">
          <span className="text-sm text-muted-foreground tabular-nums">
            第 {page} / {totalPages} 页
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => fetchLogs(1)}
              disabled={page <= 1}
              className="px-3 py-1.5 bg-secondary hover:bg-secondary/80 text-foreground text-sm rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed pointer-coarse:min-h-[44px]"
            >
              首页
            </button>
            <button
              onClick={() => fetchLogs(page - 1)}
              disabled={page <= 1}
              className="px-3 py-1.5 bg-secondary hover:bg-secondary/80 text-foreground text-sm rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed pointer-coarse:min-h-[44px]"
            >
              上一页
            </button>
            <button
              onClick={() => fetchLogs(page + 1)}
              disabled={page >= totalPages}
              className="px-3 py-1.5 bg-secondary hover:bg-secondary/80 text-foreground text-sm rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed pointer-coarse:min-h-[44px]"
            >
              下一页
            </button>
            <button
              onClick={() => fetchLogs(totalPages)}
              disabled={page >= totalPages}
              className="px-3 py-1.5 bg-secondary hover:bg-secondary/80 text-foreground text-sm rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed pointer-coarse:min-h-[44px]"
            >
              末页
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
