/**
 * 客户端管理页面
 * 客户端列表 + 在线状态 + 信任/吊销操作 + 活动日志
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { X, Users, ClipboardList, RefreshCw, Loader2 } from 'lucide-react';
import {
  PageHeader,
  Button,
  ConfirmDialog,
  ErrorState,
  StatusDot,
  Badge,
  EmptyState,
  showToast,
} from '../components/ui';
import { ElectronAPI } from '../../preload/index';

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}

interface ClientRecord {
  clientId: string;
  /** Relay 不可达（本地回退）时为 null，此时吊销不可用 */
  sessionId: string | null;
  label: string | null;
  lastSeenAt: number;
  online: boolean;
  isTrusted: boolean;
}

interface AccessLogRecord {
  id: number;
  client_id: string;
  action: string;
  path?: string;
  status: string;
  created_at: number;
}

// 视图切换项：图标与标签集中定义，键盘导航（方向键/Home/End）按此顺序循环
const VIEW_TABS = [
  { id: 'clients', label: '客户端列表', icon: <Users className="size-3.5" aria-hidden="true" /> },
  { id: 'logs', label: '活动日志', icon: <ClipboardList className="size-3.5" aria-hidden="true" /> },
] as const;

// 访问日志状态枚举转中文，与安全日志页的展示词汇保持一致
const ACCESS_STATUS_LABELS: Record<string, string> = {
  OK: '成功',
  BLOCKED: '已阻止',
};

export default function ClientsPage({ onViewSecurityAudit }: { onViewSecurityAudit?: () => void } = {}) {
  const [clients, setClients] = useState<ClientRecord[]>([]);
  const [accessLogs, setAccessLogs] = useState<AccessLogRecord[]>([]);
  const [activeSection, setActiveSection] = useState<'clients' | 'logs'>('clients');
  const viewTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [hasLoadedClients, setHasLoadedClients] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [relayUnavailable, setRelayUnavailable] = useState(false);
  const [actionError, setActionError] = useState('');
  const [pendingRevoke, setPendingRevoke] = useState<ClientRecord | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [revokeError, setRevokeError] = useState('');
  const revokeReturnRef = useRef<HTMLElement | null>(null);

  // 加载客户端列表：只有首次加载切骨架屏；10s 后台轮询保持现有列表不闪屏。
  // IPC 抛错时显示错误态+重试，而不是把已有列表清空成「暂无已注册客户端」。
  const loadClients = useCallback(async (background = false) => {
    if (!background) setIsLoading(true);
    try {
      const list = await window.electronAPI.listClients();
      setClients(list as ClientRecord[]);
      setLoadError('');
      // 主进程在 Relay 不可达时也返回 []，结合 getRelayStatus 区分「没有客户端」与「拿不到实时列表」
      const relay = await window.electronAPI.getRelayStatus?.().catch(() => null);
      setRelayUnavailable(relay ? !relay.connected : false);
    } catch (err) {
      console.error('加载客户端列表失败:', err);
      if (!background) setLoadError('读取客户端列表失败，请检查本机数据库或稍后重试。');
    } finally {
      setIsLoading(false);
      setHasLoadedClients(true);
    }
  }, []);

  // 加载访问日志
  const loadAccessLogs = useCallback(async () => {
    try {
      const logs = await window.electronAPI.getAccessLogs(200);
      setAccessLogs(logs as AccessLogRecord[]);
    } catch (err) {
      console.error('加载访问日志失败:', err);
    }
  }, []);

  // 视图切换：进入日志视图时按需加载访问日志
  const selectView = useCallback((id: 'clients' | 'logs') => {
    setActiveSection(id);
    if (id === 'logs') loadAccessLogs();
  }, [loadAccessLogs]);

  // ARIA APG tabs 键盘语义：左右方向键循环切换，Home/End 跳到首末
  const handleViewTabsKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    const last = VIEW_TABS.length - 1;
    const current = VIEW_TABS.findIndex((v) => v.id === activeSection);
    let next: number | null = null;
    if (e.key === 'ArrowRight') next = current === last ? 0 : current + 1;
    else if (e.key === 'ArrowLeft') next = current === 0 ? last : current - 1;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = last;
    if (next === null) return;
    e.preventDefault();
    selectView(VIEW_TABS[next].id);
    viewTabRefs.current[next]?.focus();
  }, [activeSection, selectView]);

  // 初始加载 + 10s 轮询（不注册 onClientJoined 事件；onClientLeft 订阅走返回的取消函数，
  // 与 App.tsx 的同名监听器互不影响）
  useEffect(() => {
    let alive = true;
    loadClients();
    loadAccessLogs();
    const timer = setInterval(() => {
      if (!alive) return;
      if (document.visibilityState === 'visible') {
        void loadClients(true);
        loadAccessLogs();
      }
    }, 10000);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && alive) {
        loadClients();
        loadAccessLogs();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [loadClients, loadAccessLogs]);

  // 会话被吊销 / 客户端离开时立即刷新（订阅返回的取消函数只移除自身，不影响 App 的监听器）
  useEffect(() => {
    const unsubLeft = window.electronAPI.onClientLeft?.(() => { void loadClients(true); });
    const unsubRevoked = window.electronAPI.onSessionRevoked?.((payload: any) => {
      const label = payload?.clientLabel || payload?.clientId;
      showToast('warning', label ? `客户端 ${String(label)} 的会话已被吊销` : '有客户端会话已被吊销', '该会话的访问凭证已失效');
      void loadClients(true);
      loadAccessLogs();
    });
    return () => {
      if (typeof unsubLeft === 'function') unsubLeft();
      if (typeof unsubRevoked === 'function') unsubRevoked();
    };
  }, [loadClients, loadAccessLogs]);

  // 信任/取消信任
  const handleTrust = async (clientId: string, trusted: boolean) => {
    setActionError('');
    try {
      const result = await window.electronAPI.trustClient(clientId, trusted);
      if (result.success) {
        await loadClients();
      } else {
        setActionError(result.error || '操作失败');
      }
    } catch (err: any) {
      setActionError(err?.message || '操作失败');
    }
  };

  // 吊销会话（必须用 sessionId；吊销后该客户端会被强制断开）
  // 先打开确认框说明后果，确认按钮明确写「吊销并断开」；失败时留在框内可重试
  const handleRevoke = (client: ClientRecord, trigger: HTMLElement) => {
    if (!client.sessionId) {
      setActionError('Relay 不可达，暂时无法吊销');
      return;
    }
    revokeReturnRef.current = trigger;
    setRevokeError('');
    setPendingRevoke(client);
  };

  const handleConfirmRevoke = async () => {
    const target = pendingRevoke;
    const sessionId = target?.sessionId;
    if (!target || !sessionId) return;
    const name = target.label || `设备 ${target.clientId.slice(0, 8)}`;
    setRevoking(true);
    setRevokeError('');
    try {
      const result = await window.electronAPI.revokeClient(sessionId, target.clientId);
      if (result.success) {
        setPendingRevoke(null);
        showToast('success', `已吊销「${name}」的会话`, '该设备已被立即断开');
        await loadClients();
        await loadAccessLogs();
      } else {
        setRevokeError(result.error || '吊销失败');
      }
    } catch (err: any) {
      setRevokeError(err?.message || '吊销失败');
    } finally {
      setRevoking(false);
    }
  };

  // 格式化时间
  const formatTime = (timestamp: number): string => {
    const ts = timestamp > 1e12 ? timestamp : timestamp * 1000;
    return new Date(ts).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  return (
    <div className="p-6">
      <PageHeader
        title="已连接客户端"
        subtitle={activeSection === 'clients' ? '管理已注册的客户端与信任状态' : '查看文件访问操作日志'}
        actions={
          <div className="flex items-center gap-2">
            {onViewSecurityAudit && (
              <Button variant="ghost" onClick={onViewSecurityAudit}>查看安全审计</Button>
            )}
            {/* 视图切换用分段控件：当前视图以 surface + 强调色文字标出，比"文字前加 ● "
                更易辨识，也不与右侧刷新按钮争夺视觉重量。
                无障碍：按 ARIA APG 的 tabs 模式实现 roving tabindex + 左右方向键/Home/End，
                避免 role="tab" 只有外壳而无键盘语义（"坏 ARIA 不如无 ARIA"）。 */}
            <div
              role="tablist"
              aria-label="客户端视图"
              className="flex items-center gap-1 rounded-sm bg-surface-subtle p-1"
              onKeyDown={handleViewTabsKeyDown}
            >
              {VIEW_TABS.map((view, index) => {
                const selected = activeSection === view.id;
                return (
                  <button
                    key={view.id}
                    ref={(el) => { viewTabRefs.current[index] = el; }}
                    role="tab"
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => selectView(view.id)}
                    className={
                      'inline-flex h-7 items-center gap-1.5 rounded-xs px-3 text-sm font-medium transition-colors duration-120 ' +
                      (selected
                        ? 'bg-surface-raised text-accent-text shadow-xs'
                        : 'text-muted-foreground hover:bg-surface-hover hover:text-foreground')
                    }
                  >
                    {view.icon}
                    {view.label}
                  </button>
                );
              })}
            </div>
            <Button variant="outline" onClick={() => {
              loadClients();
              loadAccessLogs();
            }}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          </div>
        }
      />
      {activeSection === 'clients' && (
        <p className="mb-4 text-xs text-muted-foreground">
          「标为常用」只在本机为设备加备注标记，不改变访问权限；远程设备能访问什么由「共享目录」中的权限决定。吊销会话会立即断开该设备并清除其在本机的聊天记录。
        </p>
      )}

      {/* 操作错误提示 */}
      {actionError && (
        <div
          role="alert"
          className="mb-4 flex items-center justify-between rounded-sm bg-surface-danger/10 px-4 py-2.5 text-sm text-danger-text"
        >
          <span className="min-w-0 flex-1">{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError('')}
            aria-label="关闭错误提示"
            className="ml-3 inline-flex size-6 shrink-0 items-center justify-center rounded-sm transition-colors hover:bg-surface-danger/15 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* === 客户端列表 === */}
      {activeSection === 'clients' && (
        <div>
          {isLoading && !hasLoadedClients ? (
            <div role="status" className="flex items-center justify-center py-16">
              <Loader2 className="animate-spin mr-3 size-7 text-accent-solid" aria-hidden="true" />
              <span className="text-muted-foreground">加载中…</span>
            </div>
          ) : loadError && clients.length === 0 ? (
            <ErrorState
              icon={<Users className="size-6" aria-hidden="true" />}
              title="无法加载客户端列表"
              description={loadError}
              action={<Button variant="secondary" onClick={() => { void loadClients(); }}>重试</Button>}
            />
          ) : clients.length === 0 ? (
            <EmptyState
              icon={<Users className="size-6" aria-hidden="true" />}
              title={relayUnavailable ? '未连接到 Relay，无法获取实时会话' : '暂无已注册客户端'}
              description={
                relayUnavailable
                  ? '中继未连接时无法确认哪些设备在线，避免展示过期缓存误导判断。请到「连接状态」页恢复连接。'
                  : '客户端通过 PIN 码连接后会出现在此列表'
              }
            />
          ) : (
            <div className="space-y-3">
              {clients.map((client) => (
                <div
                  key={client.sessionId || client.clientId}
                  className="flex items-center justify-between rounded-lg bg-surface-raised p-4"
                >
                  <div className="flex min-w-0 flex-1 items-center">
                    <StatusDot
                      status={client.online ? 'online' : 'offline'}
                      label={client.online ? '在线' : '离线'}
                      className="mr-3"
                    />
                    <div className="min-w-0">
                      <p
                        className="truncate font-medium"
                        title={client.label || `设备 ${client.clientId.slice(0, 8)}`}
                      >
                        {client.label || `设备 ${client.clientId.slice(0, 8)}`}
                      </p>
                      <div className="mt-0.5 flex items-center gap-3 text-xs text-muted-foreground">
                        <span title={client.clientId}>ID: {client.clientId.slice(0, 12)}…</span>
                        <span className="tabular-nums">最后活跃: {formatTime(client.lastSeenAt)}</span>
                        {client.online && (client as ClientRecord & { version?: string }).version && (
                          <span className="tabular-nums">v{(client as ClientRecord & { version?: string }).version}</span>
                        )}
                        {client.isTrusted && (
                          <Badge tone="neutral" title="本地备注标记：仅用于本机识别常用设备，不代表放宽权限">
                            常用标记
                          </Badge>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* 操作按钮 */}
                  <div className="ml-4 flex shrink-0 items-center gap-2">
                    <Button
                      variant="secondary"
                      onClick={() => handleTrust(client.clientId, !client.isTrusted)}
                    >
                      {client.isTrusted ? '取消标记' : '标为常用'}
                    </Button>
                    {!client.sessionId && (
                      <span
                        id={`revoke-unavailable-${client.clientId}`}
                        className="max-w-40 text-right text-xs leading-snug text-muted-foreground"
                      >
                        Relay 不可达，暂无法吊销
                      </span>
                    )}
                    <Button
                      variant="danger"
                      onClick={(event) => handleRevoke(client, event.currentTarget)}
                      disabled={!client.sessionId}
                      aria-describedby={
                        client.sessionId ? undefined : `revoke-unavailable-${client.clientId}`
                      }
                      title={
                        client.sessionId
                          ? '吊销该会话并立即断开连接'
                          : 'Relay 不可达，暂时无法吊销'
                      }
                    >
                      吊销
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* === 活动日志 === */}
      {activeSection === 'logs' && (
        <div>
          {accessLogs.length === 0 ? (
            <EmptyState
              icon={<ClipboardList className="size-6" aria-hidden="true" />}
              title="暂无活动日志"
              description="文件访问操作会自动记录到此处"
            />
          ) : (
            <div className="overflow-x-auto rounded-lg">
              <table className="w-full text-sm" aria-label="活动日志">
                <thead>
                  <tr className="border-b border-border/60 text-left text-muted-foreground">
                    <th className="px-4 py-3 font-medium">时间</th>
                    <th className="px-4 py-3 font-medium">客户端</th>
                    <th className="px-4 py-3 font-medium">操作</th>
                    <th className="px-4 py-3 font-medium">路径</th>
                    <th className="px-4 py-3 font-medium">状态</th>
                  </tr>
                </thead>
                <tbody>
                  {accessLogs.map((log) => {
                    const actionTone: 'list' | 'download' | 'upload' | 'delete' | 'neutral' =
                      log.action === 'LIST_DIR'
                        ? 'list'
                        : log.action === 'DOWNLOAD'
                          ? 'download'
                          : log.action === 'UPLOAD'
                            ? 'upload'
                            : log.action === 'DELETE'
                              ? 'delete'
                              : 'neutral';
                    // 英文枚举不直接展示给用户（SecurityLogs 已用中文事件标签，
                    // 两处词汇需一致）
                    const ACTION_LABELS: Record<string, string> = {
                      LIST_DIR: '列目录',
                      LIST_ALLOWED: '查看共享列表',
                      DOWNLOAD: '下载',
                      UPLOAD: '上传',
                      DELETE: '删除',
                      PREVIEW: '预览',
                      FETCH: '读取',
                    };
                    const actionLabel = ACTION_LABELS[log.action] ?? log.action;
                    return (
                      <tr
                        key={log.id}
                        className="border-b border-border/60"
                      >
                        <td className="px-4 py-2.5 tabular-nums text-muted-foreground">
                          {formatTime(log.created_at)}
                        </td>
                        <td className="px-4 py-2.5 font-mono text-xs" title={log.client_id}>
                          {log.client_id.slice(0, 12)}
                        </td>
                        <td className="px-4 py-2.5">
                          <Badge tone={actionTone}>{actionLabel}</Badge>
                        </td>
                        <td
                          className="max-w-xs truncate px-4 py-2.5 font-mono text-xs"
                          title={log.path || '-'}
                        >
                          {log.path || '-'}
                        </td>
                        <td className="px-4 py-2.5">
                          <Badge
                            tone={
                              log.status === 'OK'
                                ? 'success'
                                : log.status === 'BLOCKED'
                                  ? 'danger'
                                  : 'warning'
                            }
                          >
                            {ACCESS_STATUS_LABELS[log.status] ?? log.status}
                          </Badge>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {pendingRevoke && (
        <ConfirmDialog
          title={`吊销「${pendingRevoke.label || `设备 ${pendingRevoke.clientId.slice(0, 8)}`}」的会话？`}
          description="吊销后该设备会被立即断开，需要重新输入新的连接码（PIN）才能再次连接；此设备在本机的聊天记录也会被清除。"
          confirmLabel="吊销并断开"
          busyLabel="正在吊销…"
          tone="danger"
          busy={revoking}
          error={revokeError || null}
          onConfirm={() => { void handleConfirmRevoke(); }}
          onCancel={() => {
            if (revoking) return;
            setPendingRevoke(null);
            setRevokeError('');
          }}
          returnFocusRef={revokeReturnRef}
        />
      )}
    </div>
  );
}
