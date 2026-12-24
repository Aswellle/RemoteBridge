'use client';

import { useState, useEffect, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useRouter } from 'next/navigation';
import { Settings as SettingsIcon, Monitor, Palette, Unlink, Sun, Moon, Save, Info, Activity, RefreshCw, HardDrive, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { formatFileSize } from '@remotebridge/shared';
import { useAppStore } from '@/store/app-store';
import { useWebSocket } from '@/hooks/useWebSocket';
import { useHydrated } from '@/hooks/useHydrated';
import { applyTheme, getSavedTheme } from '@/lib/theme';
import { clearDownloadStaging, getDownloadStagingUsage } from '@/lib/download-manager';
import { getStorageEstimate, STAGING_TTL_MS, type StagingUsage } from '@/lib/download/opfs-staging';
import api from '@/lib/api';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';

interface OverviewData {
  connections: { hostsOnline: number; clientsOnline: number };
  sessions: { active: number | null };
  transfers: { active: number };
  rtc: {
    connections: {
      total: number;
      byPath: Record<string, { count: number }>;
      directSharePct: number;
      turnSharePct: number;
      relaySharePct: number;
      failurePct: number;
    };
  };
  limits: Record<string, number>;
}

export default function SettingsPage() {
  const router = useRouter();
  const { connectionStatus, hostInfo, sessionId, disconnect } = useAppStore(
    useShallow((s) => ({
      connectionStatus: s.connectionStatus,
      hostInfo: s.hostInfo,
      sessionId: s.sessionId,
      disconnect: s.disconnect,
    })),
  );
  const { disconnect: wsDisconnect } = useWebSocket();
  // 会话与主机信息来自 localStorage，服务端预渲染时为 null；水合前先按占位值
  // 渲染，避免首帧直接渲染持久化值导致水合不匹配
  const hydrated = useHydrated();

  const [clientLabel, setClientLabel] = useState('');
  const [theme, setTheme] = useState<'light' | 'dark'>('dark');
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [stagingUsage, setStagingUsage] = useState<StagingUsage | null>(null);
  const [stagingQuota, setStagingQuota] = useState<{ usage: number; quota: number } | null>(null);
  const [stagingLoading, setStagingLoading] = useState(false);
  const [confirmClearStaging, setConfirmClearStaging] = useState(false);
  const [clearingStaging, setClearingStaging] = useState(false);
  const [clearStagingError, setClearStagingError] = useState<string | null>(null);
  const clearStagingTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const disconnectTriggerRef = useRef<HTMLButtonElement | null>(null);

  const loadOverview = () => {
    setOverviewLoading(true);
    setOverviewError(null);
    api.get('/metrics/overview')
      .then((res) => {
        const data = res.data?.data as OverviewData | undefined;
        if (!data) throw new Error('invalid overview response');
        setOverview(data);
      })
      .catch(() => setOverviewError('无法获取服务状态'))
      .finally(() => setOverviewLoading(false));
  };

  useEffect(() => {
    let cancelled = false;
    api.get('/metrics/overview')
      .then((res) => {
        if (cancelled) return;
        const data = res.data?.data as OverviewData | undefined;
        if (data) setOverview(data);
        else setOverviewError('无法获取服务状态');
      })
      .catch(() => {
        if (!cancelled) setOverviewError('无法获取服务状态');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const loadStaging = () => {
    setStagingLoading(true);
    Promise.all([getDownloadStagingUsage(), getStorageEstimate()])
      .then(([usage, estimate]) => {
        setStagingUsage(usage);
        setStagingQuota(estimate);
      })
      .catch(() => {
        setStagingUsage(null);
        setStagingQuota(null);
      })
      .finally(() => setStagingLoading(false));
  };

  useEffect(() => {
    loadStaging();
  }, []);

  const handleClearStaging = async () => {
    setClearingStaging(true);
    setClearStagingError(null);
    try {
      const removed = await clearDownloadStaging();
      toast.success('已清理下载暂存', {
        description: removed > 0 ? `删除 ${removed} 个未完成的下载暂存` : '没有需要清理的暂存',
      });
      setConfirmClearStaging(false);
      loadStaging();
    } catch {
      // 失败时保留确认框并展示原因，用户可以重试或取消
      setClearStagingError('清理下载暂存失败，请稍后重试');
      toast.error('清理下载暂存失败');
    } finally {
      setClearingStaging(false);
    }
  };

  // Load saved values from localStorage
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const savedLabel = localStorage.getItem('clientLabel');
      if (savedLabel) setClientLabel(savedLabel);
      setTheme(getSavedTheme());
    }
  }, []);

  // 注意：不要用 useEffect 对 theme state 自动 applyTheme —— 初始 render 的
  // state 默认值('dark')会在挂载效应里覆写 localStorage（StrictMode 双挂载
  // 下必现），把已保存的主题冲掉。持久化只发生在用户显式切换时（toggleTheme）。

  const handleSaveLabel = () => {
    if (typeof window !== 'undefined') {
      localStorage.setItem('clientLabel', clientLabel);
      toast.success('设备标签已保存', { description: '下次连接主机时生效（连接页将自动填入）' });
    }
  };

  const handleDisconnect = () => {
    wsDisconnect();
    disconnect();
    toast.success('已断开连接');
    router.push('/');
  };

  const toggleTheme = () => {
    setTheme(prev => {
      const next = prev === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      return next;
    });
  };

  return (
    <div className="px-4 sm:px-6 lg:px-8 py-6 max-w-2xl">
      <h1 className="text-2xl font-semibold text-foreground mb-6 flex items-center gap-2">
        <SettingsIcon className="w-6 h-6 text-muted-foreground" aria-hidden="true" />
        设置
      </h1>

      <div className="space-y-6">
        {/* Client Label */}
        <section className="bg-card rounded-lg p-5 border border-border">
          <h2 className="text-sm font-semibold text-foreground uppercase tracking-wide mb-3 flex items-center gap-2">
            <Monitor className="w-4 h-4" aria-hidden="true" />
            客户端信息
          </h2>
          <label htmlFor="client-label" className="block text-sm text-muted-foreground mb-1.5">设备标签</label>
          <div className="flex gap-2">
            <input
              id="client-label"
              type="text"
              value={clientLabel}
              onChange={(e) => setClientLabel(e.target.value)}
              placeholder="我的设备"
              aria-label="设备标签"
              className="flex-1 min-w-0 px-3 py-2 bg-secondary border border-border rounded-lg text-foreground text-base sm:text-sm focus:outline-hidden focus:ring-2 focus:ring-ring focus:border-transparent pointer-coarse:min-h-[44px]"
            />
            <button
              onClick={handleSaveLabel}
              className="shrink-0 flex items-center gap-1.5 px-4 py-2 bg-primary hover:bg-primary/90 text-primary-foreground text-sm rounded-lg transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px]"
            >
              <Save className="w-4 h-4" aria-hidden="true" />
              保存
            </button>
          </div>
        </section>

        {/* Connection Info */}
        <section className="bg-card rounded-lg p-5 border border-border">
          <h2 className="text-sm font-semibold text-foreground uppercase tracking-wide mb-3 flex items-center gap-2">
            <Info className="w-4 h-4" aria-hidden="true" />
            连接信息
          </h2>
          <div className="space-y-2.5">
            <div className="flex items-start justify-between gap-4">
              <span className="text-sm text-muted-foreground shrink-0">状态</span>
              <span className={`text-sm flex items-center gap-1.5 text-right ${
                connectionStatus === 'connected' ? 'text-success' :
                connectionStatus === 'connecting' ? 'text-warning' :
                connectionStatus === 'error' ? 'text-danger-text' : 'text-muted-foreground'
              }`}>
                <span aria-hidden="true" className={`w-2 h-2 rounded-full shrink-0 ${
                  connectionStatus === 'connected' ? 'bg-success' :
                  connectionStatus === 'connecting' ? 'bg-warning' :
                  connectionStatus === 'error' ? 'bg-destructive' : 'bg-muted'
                }`} />
                {connectionStatus === 'connected' ? '已连接' :
                 connectionStatus === 'connecting' ? '连接中…' :
                 connectionStatus === 'error' ? '连接错误' : '未连接'}
              </span>
            </div>
            <div className="flex items-start justify-between gap-4">
              <span className="text-sm text-muted-foreground shrink-0">会话 ID</span>
              <span className="text-sm text-foreground font-mono min-w-0 break-all text-right">{hydrated ? sessionId || '-' : '-'}</span>
            </div>
            {hydrated && hostInfo && (
              <>
                <div className="flex items-start justify-between gap-4">
                  <span className="text-sm text-muted-foreground shrink-0">主机名</span>
                  <span className="text-sm text-foreground min-w-0 break-words text-right">{hostInfo.name || '-'}</span>
                </div>
                <div className="flex items-start justify-between gap-4">
                  <span className="text-sm text-muted-foreground shrink-0">操作系统</span>
                  <span className="text-sm text-foreground min-w-0 break-words text-right">{hostInfo.os || '-'}</span>
                </div>
                {hostInfo.version && (
                  <div className="flex items-start justify-between gap-4">
                    <span className="text-sm text-muted-foreground shrink-0">版本</span>
                    <span className="text-sm text-foreground min-w-0 break-all text-right">{hostInfo.version}</span>
                  </div>
                )}
              </>
            )}
          </div>
        </section>

        {/* Ops overview */}
        <section className="bg-card rounded-lg p-5 border border-border">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-foreground uppercase tracking-wide flex items-center gap-2">
              <Activity className="w-4 h-4" aria-hidden="true" />
              服务状态
            </h2>
            <button
              onClick={loadOverview}
              disabled={overviewLoading}
              aria-label="刷新服务状态"
              className="flex items-center gap-1.5 px-2.5 py-1.5 bg-secondary hover:bg-secondary/80 border border-border rounded-lg text-xs text-foreground transition-colors disabled:opacity-50 pointer-coarse:min-h-[44px] pointer-coarse:px-3"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${overviewLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
              刷新
            </button>
          </div>
          {overviewError ? (
            <p role="alert" className="text-sm text-danger-text">{overviewError}</p>
          ) : overview ? (
            <div className="space-y-2.5">
              <div className="flex items-start justify-between gap-3">
                <span className="text-sm text-muted-foreground min-w-0">在线主机 / 客户端</span>
                <span className="text-sm text-foreground shrink-0 text-right tabular-nums">
                  {overview.connections.hostsOnline} / {overview.connections.clientsOnline}
                </span>
              </div>
              <div className="flex items-start justify-between gap-3">
                <span className="text-sm text-muted-foreground min-w-0">活跃会话</span>
                <span className="text-sm text-foreground shrink-0 text-right tabular-nums">{overview.sessions.active ?? '-'}</span>
              </div>
              <div className="flex items-start justify-between gap-3">
                <span className="text-sm text-muted-foreground min-w-0">活跃传输</span>
                <span className="text-sm text-foreground shrink-0 text-right tabular-nums">{overview.transfers.active}</span>
              </div>
              <div className="flex items-start justify-between gap-3">
                <span className="text-sm text-muted-foreground min-w-0">RTC 连接（直连 / TURN / 中继 / 失败）</span>
                <span className="text-sm text-foreground shrink-0 text-right tabular-nums">
                  {overview.rtc.connections.byPath.direct?.count ?? 0} /{' '}
                  {overview.rtc.connections.byPath.turn?.count ?? 0} /{' '}
                  {overview.rtc.connections.byPath.relay?.count ?? 0} /{' '}
                  {overview.rtc.connections.byPath.failed?.count ?? 0}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                当前指标为本实例视角，只包含计数与聚合值。
              </p>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">正在加载…</p>
          )}
        </section>

        {/* 下载暂存 */}
        <section className="bg-card rounded-lg p-5 border border-border">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-foreground uppercase tracking-wide flex items-center gap-2">
              <HardDrive className="w-4 h-4" aria-hidden="true" />
              下载暂存
            </h2>
            <button
              onClick={loadStaging}
              disabled={stagingLoading}
              aria-label="刷新下载暂存占用"
              className="flex items-center gap-1.5 px-2.5 py-1.5 bg-secondary hover:bg-secondary/80 border border-border rounded-lg text-xs text-foreground transition-colors disabled:opacity-50 pointer-coarse:min-h-[44px] pointer-coarse:px-3"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${stagingLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
              刷新
            </button>
          </div>
          <div className="space-y-2.5">
            <div className="flex items-start justify-between gap-3">
              <span className="text-sm text-muted-foreground min-w-0">未完成的下载</span>
              <span className="text-sm text-foreground shrink-0 text-right tabular-nums">
                {stagingUsage ? `${stagingUsage.count} 个 · ${formatFileSize(stagingUsage.bytes)}` : '不可用'}
              </span>
            </div>
            {stagingQuota && (
              <div className="flex items-start justify-between gap-3">
                <span className="text-sm text-muted-foreground min-w-0">浏览器存储占用</span>
                <span className="text-sm text-foreground shrink-0 text-right tabular-nums">
                  {formatFileSize(stagingQuota.usage)} / {formatFileSize(stagingQuota.quota)}
                </span>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              下载中的数据先写入浏览器私有存储，刷新或断线后可从中断处继续；
              超过 {Math.round(STAGING_TTL_MS / (60 * 60 * 1000))} 小时未更新的暂存会自动清理。
            </p>
            <button
              ref={clearStagingTriggerRef}
              onClick={() => {
                setClearStagingError(null);
                setConfirmClearStaging(true);
              }}
              disabled={!stagingUsage || stagingUsage.count === 0}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-secondary hover:bg-secondary/80 disabled:opacity-50 disabled:cursor-not-allowed border border-border rounded-lg text-xs text-foreground transition-colors pointer-coarse:min-h-[44px]"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
              清理下载暂存
            </button>
          </div>
        </section>

        {/* Theme */}
        <section className="bg-card rounded-lg p-5 border border-border">
          <h2 className="text-sm font-semibold text-foreground uppercase tracking-wide mb-3 flex items-center gap-2">
            <Palette className="w-4 h-4" aria-hidden="true" />
            外观
          </h2>
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm text-muted-foreground shrink-0">主题</span>
            <button
              onClick={toggleTheme}
              className="flex items-center gap-2 px-3 py-1.5 bg-secondary hover:bg-secondary/80 border border-border rounded-lg text-sm text-foreground transition-colors pointer-coarse:min-h-[44px]"
            >
              {theme === 'dark' ? (
                <>
                  <Sun className="w-4 h-4" aria-hidden="true" />
                  切换到浅色模式
                </>
              ) : (
                <>
                  <Moon className="w-4 h-4" aria-hidden="true" />
                  切换到深色模式
                </>
              )}
            </button>
          </div>
        </section>

        {/* Disconnect */}
        {connectionStatus === 'connected' && (
          <section className="bg-card rounded-lg p-5 border border-destructive/40">
            <h2 className="text-sm font-semibold text-destructive uppercase tracking-wide mb-3 flex items-center gap-2">
              <Unlink className="w-4 h-4" aria-hidden="true" />
              连接操作
            </h2>
            <button
              ref={disconnectTriggerRef}
              onClick={() => setConfirmDisconnect(true)}
              className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-destructive/20 hover:bg-destructive/40 text-danger-text text-sm font-medium rounded-lg transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px]"
            >
              <Unlink className="w-4 h-4" aria-hidden="true" />
              断开连接
            </button>
          </section>
        )}
      </div>

      {confirmDisconnect && (
        <ConfirmDialog
          title="断开当前连接？"
          description="断开后需要重新输入桌面端生成的连接码才能再次连接，进行中的传输会被取消。"
          confirmLabel="断开连接"
          tone="danger"
          onConfirm={() => {
            setConfirmDisconnect(false);
            handleDisconnect();
          }}
          onCancel={() => setConfirmDisconnect(false)}
          returnFocusRef={disconnectTriggerRef}
        />
      )}

      {confirmClearStaging && (
        <ConfirmDialog
          title="清理下载暂存？"
          description={
            <>
              将取消进行中的下载，并删除 {stagingUsage?.count ?? 0} 个未完成的下载暂存
              （{formatFileSize(stagingUsage?.bytes ?? 0)}）及其恢复记录。此操作无法撤销。
            </>
          }
          confirmLabel="确认清理"
          busyLabel="清理中…"
          tone="danger"
          busy={clearingStaging}
          error={clearStagingError}
          onConfirm={() => { void handleClearStaging(); }}
          onCancel={() => {
            if (clearingStaging) return;
            setConfirmClearStaging(false);
            setClearStagingError(null);
          }}
          returnFocusRef={clearStagingTriggerRef}
        />
      )}
    </div>
  );
}
