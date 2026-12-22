import { useState, useEffect, useCallback, useRef } from 'react';
import {
  Link2,
  FolderOpen,
  Users,
  MessageSquare,
  ShieldCheck,
  Settings,
  Copy,
  Check,
  Unlink,
  Plus,
  Pencil,
  Trash2,
  ArrowRight,
  Monitor,
  AlertCircle,
  Download,
  X,
  ChevronDown,
} from 'lucide-react';
import { ElectronAPI, SettingsData, UpdateStatus } from '../preload/index';
import { applyTheme } from './theme';
import SecurityLogs from './pages/SecurityLogs';
import MessagesPage from './pages/Messages';
import ClientsPage from './pages/Clients';
import SettingsPage from './pages/Settings';
import {
  Badge,
  Button,
  DataList,
  DataRow,
  EmptyState,
  IconButton,
  Input,
  PageHeader,
  StatusDot,
  ToastContainer,
  showToast,
} from './components/ui';

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}

// ===== 更新横幅 =====
// 只承载"有新版可升级"这类需要用户动作的提示：发现新版本 / 下载中 / 已就绪。
// 检查失败不再占用横幅（错误只在"关于"页内联展示）：一次网络抖动曾让横幅长期驻留
// 并遮挡正常操作。横幅按版本号记忆关闭状态，关掉后同一版本不再弹出，出现更新的
// 版本时重新提示。
function UpdateBanner({
  status,
  dismissedVersion,
  onDownload,
  onInstall,
  onDismiss,
}: {
  status: UpdateStatus;
  dismissedVersion: string | null;
  onDownload: () => void;
  onInstall: () => void;
  onDismiss: (version: string) => void;
}) {
  const closeButton = (version: string) => (
    <button
      onClick={() => onDismiss(version)}
      title="关闭提示"
      aria-label="关闭更新提示"
      className="flex size-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
    >
      <X className="size-4" aria-hidden="true" />
    </button>
  );

  if (status.state === 'available' && status.version !== dismissedVersion) {
    return (
      <div className="flex items-center gap-3 border-b border-accent-border/20 bg-accent-surface/10 px-4 py-2 text-sm">
        <Download className="size-4 shrink-0 text-accent-text" aria-hidden="true" />
        <span className="text-foreground">
          发现新版本 <span className="font-semibold">v{status.version}</span>
        </span>
        <button
          onClick={onDownload}
          className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-sm bg-accent-solid px-3 text-xs font-medium text-primary-foreground transition-colors hover:brightness-110 active:scale-[0.96]"
        >
          <Download className="size-3.5" aria-hidden="true" />
          下载更新
        </button>
        {closeButton(status.version)}
      </div>
    );
  }

  if (status.state === 'downloading' && status.version !== dismissedVersion) {
    return (
      <div className="flex items-center gap-3 border-b border-accent-border/20 bg-accent-surface/10 px-4 py-2 text-sm">
        <span className="whitespace-nowrap text-foreground">
          正在下载{status.version ? ` v${status.version}` : '更新'}…
        </span>
        <div
          className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-subtle"
          role="progressbar"
          aria-valuenow={status.percent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className="h-full rounded-full bg-accent-solid transition-[width] duration-300"
            style={{ width: `${Math.min(status.percent, 100)}%` }}
          />
        </div>
        <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
          {status.percent}%
        </span>
        {closeButton(status.version || 'downloading')}
      </div>
    );
  }

  if (status.state === 'downloaded' && status.version !== dismissedVersion) {
    return (
      <div className="flex items-center gap-3 border-b border-success/20 bg-success/10 px-4 py-2 text-sm">
        <Check className="size-4 shrink-0 text-success" aria-hidden="true" />
        <span className="text-foreground">
          v<span className="font-semibold">{status.version}</span> 已下载完毕，重启即可完成升级
        </span>
        <button
          onClick={onInstall}
          className="ml-auto inline-flex h-8 items-center rounded-sm bg-success px-3 text-xs font-medium text-success-foreground transition-colors hover:brightness-110 active:scale-[0.96]"
        >
          立即安装
        </button>
        {closeButton(status.version)}
      </div>
    );
  }

  // idle / checking / not-available / error：不显示横幅
  return null;
}

// ===== Skeleton 组件 =====
function Skeleton({ className = '' }: { className?: string }) {
  return (
    <div className={`animate-pulse bg-secondary rounded-xs ${className}`} />
  );
}

// ===== 侧边栏导航项 =====
function NavButton({
  active,
  onClick,
  icon,
  label,
  badge,
  badgeLabel,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  badge?: number;
  /** 徽标的可访问说明（如「2 个在线」「3 条未读」），视觉徽标对读屏隐藏 */
  badgeLabel?: string;
}) {
  return (
    <button
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      className={`relative flex items-center w-full px-4 py-3 transition-colors ${
        active
          ? 'bg-secondary/80 text-foreground'
          : 'text-muted-foreground hover:bg-secondary/40 hover:text-foreground'
      }`}
    >
      {/* 活跃指示条 */}
      {active && (
        <div className="absolute left-0 top-1/2 -translate-y-1/2 w-1 h-6 bg-primary rounded-r" />
      )}
      <span className="mr-3 shrink-0">{icon}</span>
      <span className="text-sm font-medium">{label}</span>
      {badge !== undefined && badge > 0 && (
        <>
          <span
            aria-hidden="true"
            className="ml-auto bg-destructive text-destructive-foreground text-xs font-bold rounded-full min-w-5 px-1 h-5 flex items-center justify-center"
          >
            {badge > 99 ? '99+' : badge}
          </span>
          <span className="sr-only">{badgeLabel ?? `${badge} 条`}</span>
        </>
      )}
    </button>
  );
}

// ===== 图标（与 apps/web 的 dashboard 导航共用 lucide-react 图标库） =====
const Icons = {
  link: <Link2 className="w-5 h-5" aria-hidden="true" />,
  folder: <FolderOpen className="w-5 h-5" aria-hidden="true" />,
  users: <Users className="w-5 h-5" aria-hidden="true" />,
  chat: <MessageSquare className="w-5 h-5" aria-hidden="true" />,
  shield: <ShieldCheck className="w-5 h-5" aria-hidden="true" />,
  copy: <Copy className="w-4 h-4" aria-hidden="true" />,
  check: <Check className="w-4 h-4" aria-hidden="true" />,
  disconnect: <Unlink className="w-4 h-4" aria-hidden="true" />,
  plus: <Plus className="w-5 h-5" aria-hidden="true" />,
  edit: <Pencil className="w-4 h-4" aria-hidden="true" />,
  trash: <Trash2 className="w-4 h-4" aria-hidden="true" />,
  settings: <Settings className="w-5 h-5" aria-hidden="true" />,
};

// 目录在界面上的显示名：优先别名，其次路径最后一段，避免把整条路径当标题
function getDirectoryDisplayName(dir: { label?: string; path?: string }): string {
  const label = typeof dir?.label === 'string' ? dir.label.trim() : '';
  if (label) return label;
  const path = typeof dir?.path === 'string' ? dir.path : '';
  const segments = path.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] || path || '未命名目录';
}

export default function App() {
  const [systemInfo, setSystemInfo] = useState<{
    hostname: string;
    platform: string;
    arch: string;
    release?: string;
    osVersion?: string;
    appVersion?: string;
    electronVersion?: string;
    nodeVersion?: string;
  } | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<'idle' | 'connecting' | 'connected' | 'error'>('idle');
  const [generatedPin, setGeneratedPin] = useState('');
  const [directories, setDirectories] = useState<any[]>([]);
  const [clients, setClients] = useState<any[]>([]);
  // 未读消息按发送方客户端累计；由 App 统一维护，导航徽标与消息中心共用同一份数据
  const [unreadByClient, setUnreadByClient] = useState<Record<string, number>>({});
  // 最近一条实时消息（带递增序号），转发给已挂载的消息中心，避免两处争抢 IPC 订阅
  const [latestIncoming, setLatestIncoming] = useState<{ seq: number; data: any } | null>(null);
  const incomingSeqRef = useRef(0);
  const activeTabRef = useRef<'home' | 'dirs' | 'clients' | 'messages' | 'security' | 'settings'>('home');
  // 消息中心当前正在查看的会话；查看中的会话收到消息不计未读
  const activeMessageClientRef = useRef<string | null>(null);
  const [activeTab, setActiveTab] = useState<'home' | 'dirs' | 'clients' | 'messages' | 'security' | 'settings'>('home');
  activeTabRef.current = activeTab;
  const [isLoading, setIsLoading] = useState(true);
  const [copiedPin, setCopiedPin] = useState(false);
  const copiedPinTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [pinError, setPinError] = useState('');
  const [pinCopyError, setPinCopyError] = useState('');
  const [pinExpiresAt, setPinExpiresAt] = useState<number | null>(null);
  const [pinTimeLeft, setPinTimeLeft] = useState<number | null>(null);
  const [pinExpired, setPinExpired] = useState(false);
  const [isGeneratingPin, setIsGeneratingPin] = useState(false);
  const pinDisplayRef = useRef<HTMLDivElement>(null);
  const [editingAlias, setEditingAlias] = useState<number | null>(null);
  const [aliasValue, setAliasValue] = useState('');
  const [aliasError, setAliasError] = useState('');
  const [savingAliasId, setSavingAliasId] = useState<number | null>(null);
  const [pendingRemoveId, setPendingRemoveId] = useState<number | null>(null);
  const [removingId, setRemovingId] = useState<number | null>(null);
  const [showClearAllConfirm, setShowClearAllConfirm] = useState(false);
  const [isClearingAll, setIsClearingAll] = useState(false);
  const [updatingPermissionId, setUpdatingPermissionId] = useState<number | null>(null);
  const [directoryError, setDirectoryError] = useState<{ dirId: number | null; message: string } | null>(null);
  const removeTriggerRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const clearAllTriggerRef = useRef<HTMLButtonElement>(null);
  const [latency, setLatency] = useState(0);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>({ state: 'idle' });
  // 用户手动关闭过的更新版本号：同一版本不再弹横幅，出现更新的版本时重新提示
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(null);
  // 中继服务端信息（版本/实例 ID）：来自 /health，主进程内 60s 缓存
  const [relayInfo, setRelayInfo] = useState<{ reachable: boolean; version?: string; instanceId?: string; error?: string }>(
    { reachable: true },
  );
  // 最近一次中继检查完成的时刻，用于诊断区显示检查时间
  const [relayCheckedAt, setRelayCheckedAt] = useState<number | null>(null);
  const [lrStatus, setLrStatus] = useState<'stopped' | 'starting' | 'running' | 'error'>('stopped');
  const [showFirstLaunchModal, setShowFirstLaunchModal] = useState(false);

  // 检测是否首次启动
  useEffect(() => {
    window.electronAPI.isFirstLaunch?.().then((isFirst: boolean) => {
      if (isFirst) setShowFirstLaunchModal(true);
    }).catch(() => {});
  }, []);

  // 轮询本地中继状态（每 5s），避免与 Settings 页的事件监听器冲突
  useEffect(() => {
    const poll = async () => {
      try {
        const state = await window.electronAPI.localRelayGetState();
        setLrStatus(state.status as any);
      } catch {}
    };
    poll();
    const timer = setInterval(poll, 5000);
    return () => clearInterval(timer);
  }, []);

  const handleCloseFirstLaunchModal = async (goToSettings = false) => {
    setShowFirstLaunchModal(false);
    await window.electronAPI.markFirstLaunchDone?.();
    if (goToSettings) setActiveTab('settings');
  };

  const firstLaunchDialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!showFirstLaunchModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') handleCloseFirstLaunchModal(false);
    };
    document.addEventListener('keydown', onKey);
    const t = setTimeout(() => {
      firstLaunchDialogRef.current?.querySelector<HTMLElement>(
        'button, [tabindex]:not([tabindex="-1"])'
      )?.focus();
    }, 60);
    return () => { document.removeEventListener('keydown', onKey); clearTimeout(t); };
  }, [showFirstLaunchModal]);

  const handleClearAllDirectories = async () => {
    if (isClearingAll) return;
    setDirectoryError(null);
    setIsClearingAll(true);
    try {
      const result = await window.electronAPI.clearAllDirectories();
      if (!result?.success) {
        setDirectoryError({ dirId: null, message: '清空共享目录失败，请重试。' });
        return;
      }
      setDirectories([]);
      setShowClearAllConfirm(false);
      setPendingRemoveId(null);
      setEditingAlias(null);
      showToast('success', '已清空全部共享目录');
    } catch (err: any) {
      setDirectoryError({
        dirId: null,
        message: `清空共享目录失败：${err?.message || '请稍后重试'}`,
      });
    } finally {
      setIsClearingAll(false);
    }
  };

  // 加载系统信息
  useEffect(() => {
    async function load() {
      try {
        const info = await window.electronAPI.getSystemInfo();
        setSystemInfo(info);
      } catch (err) {
        console.error('获取系统信息失败:', err);
      } finally {
        setIsLoading(false);
      }
    }
    load();
  }, []);

  // 应用持久化的主题（设置页保存时也会即时切换）
  useEffect(() => {
    window.electronAPI.getSettings?.()
      .then((s: SettingsData) => applyTheme(s.theme))
      .catch(() => {});
  }, []);

  // 已连接客户端实时列表（relay 实时数据；事件触发 + 10s 轮询双保险）
  const refreshClients = useCallback(async () => {
    try {
      const list = await window.electronAPI.listClients();
      setClients(list);
    } catch {
      // relay 不可达时保留上次数据
    }
  }, []);

  // 只在已连接时轮询客户端列表（避免启动时用旧数据渲染）
  useEffect(() => {
    if (connectionStatus !== 'connected') return;
    refreshClients();
    const timer = setInterval(refreshClients, 10000);
    return () => clearInterval(timer);
  }, [connectionStatus, refreshClients]);

  // 初始化时查询当前连接状态（主进程启动时会自动连接 Relay）
  useEffect(() => {
    window.electronAPI.getRelayStatus?.()
      .then((status: { connected: boolean }) => {
        if (status?.connected) {
          setConnectionStatus('connected');
        }
      })
      .catch(() => {});
  }, []);

  // 监听连接状态
  useEffect(() => {
    window.electronAPI.onConnectionStatus((data: any) => {
      const next = data.status === 'connected' ? 'connected' :
        data.status === 'error' ? 'error' : 'idle';
      setConnectionStatus(next);
      if (next === 'connected') {
        // 连接（或重连）成功后立即刷新客户端列表，不等下一次 10s 轮询
        refreshClients();
        setPinExpired(false);
      } else {
        // 断开或出错时清除旧 PIN，重连后不显示已过期的连接码
        setGeneratedPin('');
        setPinError('');
        setPinCopyError('');
        setPinExpiresAt(null);
        setPinExpired(false);
        setCopiedPin(false);
      }
    });

    window.electronAPI.onClientJoined(() => {
      refreshClients();
    });

    window.electronAPI.onNewMessage((data: any) => {
      incomingSeqRef.current += 1;
      setLatestIncoming({ seq: incomingSeqRef.current, data });
      // 只有带发送方标识的会话消息计未读；系统消息不进入任何会话未读
      const senderId: string | undefined =
        typeof data?.senderId === 'string' && data.senderId ? data.senderId : undefined;
      if (!senderId) return;
      const viewingConversation =
        activeTabRef.current === 'messages' && activeMessageClientRef.current === senderId;
      if (viewingConversation) return;
      setUnreadByClient((prev) => ({
        ...prev,
        [senderId]: (prev[senderId] ?? 0) + 1,
      }));
    });

    return () => {
      window.electronAPI.removeAllListeners('event:connection-status');
      window.electronAPI.removeAllListeners('event:client-joined');
      window.electronAPI.removeAllListeners('event:new-message');
    };
  }, []);

  // 中继服务端信息（版本/可达性）：连接状态变化时刷新，未连接时也拉一次以区分
  // "中继未启动"与"已启动但主机未连接"（/health 是公开端点）
  const refreshRelayInfo = useCallback(async () => {
    try {
      const info = await window.electronAPI.getRelayServerInfo?.();
      if (info) setRelayInfo(info);
    } catch {
      // 保留上次检查结果
    } finally {
      setRelayCheckedAt(Date.now());
    }
  }, []);

  useEffect(() => {
    void refreshRelayInfo();
  }, [connectionStatus, refreshRelayInfo]);

  // 轮询延迟
  useEffect(() => {
    if (connectionStatus !== 'connected') {
      setLatency(0);
      return;
    }
    const interval = setInterval(async () => {
      try {
        const rtt = await window.electronAPI.getRelayLatency();
        setLatency(rtt);
      } catch {}
    }, 3000);
    return () => clearInterval(interval);
  }, [connectionStatus]);

  // 订阅更新状态推送 + 启动时同步当前状态
  useEffect(() => {
    window.electronAPI.getUpdateStatus?.().then(setUpdateStatus).catch(() => {});
    window.electronAPI.onUpdateStatus?.((s: UpdateStatus) => setUpdateStatus(s));
    return () => { window.electronAPI.removeAllListeners('event:update-status'); };
  }, []);

  const handleDownloadUpdate = () => { window.electronAPI.downloadUpdate?.().catch(() => {}); };
  const handleInstallUpdate = () => { window.electronAPI.installUpdate?.(); };

  // 注册 Host
  const handleRegister = async () => {
    setConnectionStatus('connecting');
    try {
      const result = await window.electronAPI.registerHost();
      if (result.success) {
        setConnectionStatus('connected');
      } else {
        setConnectionStatus('error');
        showToast(
          'error',
          '无法连接到 Relay 服务器',
          '请先启动本地 Relay 服务器，或在设置中配置远程服务器地址。',
          {
            label: '打开设置',
            onClick: () => setActiveTab('settings'),
          },
        );
      }
    } catch {
      setConnectionStatus('error');
      showToast(
        'error',
        '无法连接到 Relay 服务器',
        '请先启动本地 Relay 服务器，或在设置中配置远程服务器地址。',
        {
          label: '打开设置',
          onClick: () => setActiveTab('settings'),
        },
      );
    }
  };

  // 断开连接（真正断开 Relay WS，而不只是重置 UI）
  const handleDisconnect = async () => {
    try {
      await window.electronAPI.disconnectRelay?.();
    } catch (err) {
      console.error('断开连接失败:', err);
    }
    setConnectionStatus('idle');
    setGeneratedPin('');
    setPinError('');
    setPinCopyError('');
    setPinExpiresAt(null);
    setPinExpired(false);
    setCopiedPin(false);
    setClients([]);
    setUnreadByClient({});
    setLatestIncoming(null);
  };

  // 卸载时清理复制反馈计时器
  useEffect(() => () => {
    if (copiedPinTimerRef.current) clearTimeout(copiedPinTimerRef.current);
  }, []);

  // PIN 生成后滚动到展示区域完全可见
  useEffect(() => {
    if (generatedPin && pinDisplayRef.current) {
      pinDisplayRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }
  }, [generatedPin]);

  // PIN 倒计时：每秒更新剩余时间，到期后清除失效数字并标记为已过期
  useEffect(() => {
    if (!pinExpiresAt) { setPinTimeLeft(null); return; }
    const tick = () => {
      const left = Math.max(0, Math.round(pinExpiresAt - Date.now() / 1000));
      setPinTimeLeft(left);
      if (left === 0) {
        setGeneratedPin('');
        setPinExpiresAt(null);
        setPinExpired(true);
        setPinCopyError('');
        setCopiedPin(false);
      }
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [pinExpiresAt]);

  // 生成 PIN
  const handleGeneratePin = async () => {
    if (isGeneratingPin) return;
    setPinError('');
    setPinCopyError('');
    setIsGeneratingPin(true);
    try {
      const result = await window.electronAPI.generatePin(300); // 5 分钟
      if (result.success && result.data) {
        setGeneratedPin(result.data.pin);
        setPinExpiresAt(result.data.expiresAt ?? null);
        setPinExpired(false);
        setCopiedPin(false);
      } else {
        setPinError(result.error || '生成连接码失败，请检查与 Relay 的连接');
      }
    } catch (err: any) {
      setPinError(err?.message || '生成连接码失败');
      console.error('生成 PIN 失败:', err);
    } finally {
      setIsGeneratingPin(false);
    }
  };

  // 复制 PIN
  const handleCopyPin = async () => {
    if (!generatedPin) return;
    setPinCopyError('');
    try {
      await navigator.clipboard.writeText(generatedPin);
      setCopiedPin(true);
      if (copiedPinTimerRef.current) clearTimeout(copiedPinTimerRef.current);
      copiedPinTimerRef.current = setTimeout(() => {
        setCopiedPin(false);
        copiedPinTimerRef.current = null;
      }, 2000);
    } catch (err) {
      console.error('复制失败:', err);
      setCopiedPin(false);
      setPinCopyError('复制失败，请选中连接码后手动复制');
    }
  };

  // 复用同一份目录列表刷新逻辑，保存/移除后以主进程返回为准
  const reloadDirectories = useCallback(async () => {
    const dirs = await window.electronAPI.listDirectories();
    setDirectories(dirs);
  }, []);

  // 添加目录
  const handleAddDirectory = async () => {
    setDirectoryError(null);
    try {
      const path = await window.electronAPI.selectDirectory();
      if (!path) return;
      const result = await window.electronAPI.addDirectory(path);
      if (result && result.success === false) {
        setDirectoryError({
          dirId: null,
          message: `添加目录失败：${result.error || '请重试'}`,
        });
        return;
      }
      await reloadDirectories();
      showToast('success', '已添加共享目录');
    } catch (err: any) {
      setDirectoryError({
        dirId: null,
        message: `添加目录失败：${err?.message || '请稍后重试'}`,
      });
    }
  };

  // 移除单个目录：先由行内确认区确认，再执行并反馈结果
  const handleRemoveDirectory = async (dir: any) => {
    if (removingId !== null) return;
    setDirectoryError(null);
    setRemovingId(dir.id);
    const name = getDirectoryDisplayName(dir);
    try {
      const result = await window.electronAPI.removeDirectory(dir.id);
      if (result && result.success === false) {
        setDirectoryError({
          dirId: dir.id,
          message: `移除「${name}」失败，请重试。`,
        });
        return;
      }
      await reloadDirectories();
      setPendingRemoveId(null);
      showToast('success', `已移除共享目录「${name}」`);
    } catch (err: any) {
      setDirectoryError({
        dirId: dir.id,
        message: `移除「${name}」失败：${err?.message || '请稍后重试'}`,
      });
    } finally {
      setRemovingId(null);
    }
  };

  // 修改远端权限：以主进程返回结果为准，失败时保留原权限并显示原因
  const handleUpdatePermission = async (dir: any, permission: string) => {
    if (updatingPermissionId !== null) return;
    setDirectoryError(null);
    setUpdatingPermissionId(dir.id);
    const name = getDirectoryDisplayName(dir);
    try {
      const result = (await window.electronAPI.updatePermission(dir.id, permission)) as
        | { success?: boolean; error?: string }
        | undefined;
      if (result && result.success === false) {
        setDirectoryError({
          dirId: dir.id,
          message: `「${name}」权限保存失败：${result.error || '请重试'}`,
        });
        return;
      }
      await reloadDirectories();
      showToast('success', '目录权限已更新');
    } catch (err: any) {
      setDirectoryError({
        dirId: dir.id,
        message: `「${name}」权限保存失败：${err?.message || '请稍后重试'}`,
      });
    } finally {
      setUpdatingPermissionId(null);
    }
  };

  // 编辑别名
  const handleEditAlias = (dir: any) => {
    setDirectoryError(null);
    setEditingAlias(dir.id);
    setAliasValue(dir.label || '');
    setAliasError('');
    setPendingRemoveId(null);
  };

  const handleCancelAliasEdit = () => {
    setEditingAlias(null);
    setAliasError('');
  };

  // 保存别名：失败时保留草稿与编辑态，直到用户修改或取消
  const handleSaveAlias = async (dirId: number) => {
    if (savingAliasId !== null) return;
    setAliasError('');
    setSavingAliasId(dirId);
    try {
      const result = await window.electronAPI.saveAlias(dirId, aliasValue);
      if (result && result.success === false) {
        setAliasError(`保存别名失败：${result.error || '请重试'}`);
        return;
      }
      setDirectories(prev =>
        prev.map(d => (d.id === dirId ? { ...d, label: aliasValue } : d))
      );
      setEditingAlias(null);
      showToast('success', '别名已保存');
    } catch (err: any) {
      setAliasError(`保存别名失败：${err?.message || '请稍后重试'}`);
    } finally {
      setSavingAliasId(null);
    }
  };

  // 复制目录完整路径
  const handleCopyDirectoryPath = async (dir: any) => {
    try {
      await navigator.clipboard.writeText(dir.path || '');
      showToast('success', '目录路径已复制');
    } catch {
      showToast('error', '复制路径失败', '请选中路径文本手动复制');
    }
  };

  // 加载目录列表
  useEffect(() => {
    async function loadDirs() {
      try {
        const dirs = await window.electronAPI.listDirectories();
        setDirectories(dirs);
      } catch (err) {
        console.error('加载目录失败:', err);
      }
    }
    loadDirs();
  }, []);

  // 格式化平台名
  const getPlatformName = (platform: string) => {
    switch (platform) {
      case 'win32': return 'Windows';
      case 'darwin': return 'macOS';
      case 'linux': return 'Linux';
      default: return platform;
    }
  };

  // 在线客户端与 Web 端版本：版本由客户端握手时上报，仅在线期间可知
  const onlineClients = clients.filter((c: any) => c.online);
  const onlineClientCount = onlineClients.length;
  const unreadMessageCount = Object.values(unreadByClient).reduce((sum, count) => sum + count, 0);

  const clearUnreadForClient = useCallback((clientId: string) => {
    setUnreadByClient((prev) => (prev[clientId] ? { ...prev, [clientId]: 0 } : prev));
  }, []);
  const handleActiveMessageClientChange = useCallback((clientId: string | null) => {
    activeMessageClientRef.current = clientId;
  }, []);
  const webVersion: string | undefined = onlineClients.find((c: any) => c.version)?.version;
  const formatCheckTime = (timestamp: number): string => {
    const date = new Date(timestamp);
    return [date.getHours(), date.getMinutes(), date.getSeconds()]
      .map((part) => String(part).padStart(2, '0'))
      .join(':');
  };
  const availability = (() => {
    const relayUnreachable = relayInfo.reachable === false;
    switch (connectionStatus) {
      case 'connected':
        return {
          dot: 'bg-success',
          title: '主机已就绪，可远程访问',
          detail: '主机已注册到 Relay。生成一次性连接码后，远程设备即可通过浏览器访问此电脑。',
        };
      case 'connecting':
        return {
          dot: 'bg-warning animate-pulse',
          title: '正在连接 Relay…',
          detail: '正在向 Relay 注册主机，请稍候。',
        };
      case 'error':
        return {
          dot: 'bg-destructive',
          title: '无法连接到 Relay',
          detail: relayUnreachable
            ? 'Relay 服务器不可达。请确认服务器已启动，或在设置中检查服务器地址后重试。'
            : 'Relay 可达，但主机未完成注册。请重试连接，或在设置中检查连接配置。',
        };
      default:
        return {
          dot: 'bg-muted-foreground/40',
          title: '尚未连接到 Relay',
          detail: relayUnreachable
            ? '当前无法访问 Relay 服务器。请先启动服务器，或在设置中检查服务器地址。'
            : '点击「连接到 Relay 服务器」完成注册；连接成功后即可生成一次性连接码。',
        };
    }
  })();

  return (
    <div className="flex flex-col h-screen bg-background text-foreground">
      <div className="sr-only" aria-live="polite" aria-atomic="true" role="status">
        {connectionStatus === 'connected' && '已连接到 Relay 服务器'}
        {connectionStatus === 'connecting' && '正在连接'}
        {connectionStatus === 'error' && '连接失败'}
      </div>
      <UpdateBanner
        status={updateStatus}
        dismissedVersion={dismissedUpdateVersion}
        onDownload={handleDownloadUpdate}
        onInstall={handleInstallUpdate}
        onDismiss={setDismissedUpdateVersion}
      />
      <div className="flex flex-1 min-h-0">
      {/* 侧边栏 */}
      <aside className="w-64 bg-surface-subtle flex flex-col shrink-0">
        {/* Logo + 版本号 */}
        <div className="p-4 pb-3">
          <h1 className="text-xl font-bold text-accent-text">RemoteBridge</h1>
          <p className="text-xs text-muted-foreground mt-1">Host 模式{systemInfo?.appVersion ? ` · v${systemInfo.appVersion}` : ''}</p>
        </div>

        {/* 导航 */}
        <nav className="flex-1 mt-2" aria-label="主导航">
          {isLoading ? (
            // 导航骨架屏
            <div className="space-y-2 px-4 py-2">
              {[...Array(5)].map((_, i) => (
                <Skeleton key={i} className="h-10 w-full" />
              ))}
            </div>
          ) : (
            <>
              <NavButton
                active={activeTab === 'home'}
                onClick={() => setActiveTab('home')}
                icon={Icons.link}
                label="连接状态"
              />
              <NavButton
                active={activeTab === 'dirs'}
                onClick={() => setActiveTab('dirs')}
                icon={Icons.folder}
                label="共享目录"
              />
              <NavButton
                active={activeTab === 'clients'}
                onClick={() => setActiveTab('clients')}
                icon={Icons.users}
                label="已连接客户端"
                badge={onlineClientCount}
                badgeLabel={`${onlineClientCount} 个在线`}
              />
              <NavButton
                active={activeTab === 'messages'}
                onClick={() => setActiveTab('messages')}
                icon={Icons.chat}
                label="消息中心"
                badge={unreadMessageCount}
                badgeLabel={`${unreadMessageCount} 条未读`}
              />
              <NavButton
                active={activeTab === 'security'}
                onClick={() => setActiveTab('security')}
                icon={Icons.shield}
                label="安全审计"
              />
              <NavButton
                active={activeTab === 'settings'}
                onClick={() => setActiveTab('settings')}
                icon={Icons.settings}
                label="设置"
              />
            </>
          )}
        </nav>

        {/* 底部系统信息：以浅面板与导航区分离（背景形状优先于分割线），
            两行分别为「本机 + 主机名」与「系统」，长主机名截断并保留完整值可达 */}
        <div className="p-4 pt-3">
          {isLoading ? (
            <div className="space-y-2">
              <Skeleton className="h-3 w-3/4" />
              <Skeleton className="h-3 w-1/2" />
            </div>
          ) : (
            <div className="rounded-sm bg-surface-raised/60 px-3 py-2.5">
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <ArrowRight className="size-3 shrink-0" aria-hidden="true" />
                <span className="shrink-0">本机</span>
                <span
                  className="min-w-0 flex-1 truncate text-right font-mono text-[11px] leading-4 text-foreground"
                  title={systemInfo?.hostname || undefined}
                >
                  {systemInfo?.hostname || '—'}
                </span>
              </div>
              <div className="mt-1.5 flex items-center gap-2 text-xs text-muted-foreground">
                <Monitor className="size-3 shrink-0" aria-hidden="true" />
                <span className="shrink-0">系统</span>
                <span
                  className="min-w-0 flex-1 truncate text-right text-foreground"
                  title={
                    systemInfo
                      ? `${getPlatformName(systemInfo.platform)} ${systemInfo.arch}`
                      : undefined
                  }
                >
                  {systemInfo
                    ? `${getPlatformName(systemInfo.platform)} ${systemInfo.arch}`
                    : '—'}
                </span>
              </div>
            </div>
          )}
        </div>

      </aside>

      <main className="flex-1 overflow-auto bg-surface-canvas">
        {/* === 连接状态页 === */}
        {activeTab === 'home' && (
          <div className="p-8">
            <PageHeader
              title="连接状态"
              subtitle="确认主机是否可以远程访问，并生成一次性连接码"
            />

            {isLoading ? (
              // 连接状态骨架屏
              <div className="space-y-6">
                <div className="bg-surface-raised rounded-xl p-6">
                  <Skeleton className="h-3 w-20" />
                  <Skeleton className="mt-3 h-7 w-56" />
                  <Skeleton className="mt-3 h-4 w-full max-w-md" />
                  <Skeleton className="mt-5 h-10 w-44" />
                </div>
              </div>
            ) : (
              <>
                {/* 第一层：当前可用性 + 主操作入口 */}
                <section
                  aria-labelledby="host-availability-heading"
                  className="bg-surface-raised rounded-xl p-6 mb-6 shadow-xs shadow-black/5 dark:shadow-none"
                >
                  <div className="flex flex-col gap-6 lg:flex-row lg:items-start lg:justify-between">
                    <div className="min-w-0">
                      <p className="text-xs font-semibold tracking-wider text-muted-foreground">
                        当前可用性
                      </p>
                      <div className="mt-2 flex items-center gap-2.5">
                        <span
                          aria-hidden="true"
                          className={`inline-block size-2.5 shrink-0 rounded-full ${availability.dot}`}
                        />
                        <h3
                          id="host-availability-heading"
                          className="text-2xl font-semibold text-foreground"
                        >
                          {availability.title}
                        </h3>
                      </div>
                      <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted-foreground">
                        {availability.detail}
                      </p>
                      <p className="mt-3 text-sm text-foreground">
                        在线客户端{' '}
                        <span className="font-semibold tabular-nums">{onlineClientCount}</span> 个
                        <span className="text-muted-foreground">
                          （共 {clients.length} 个会话）
                        </span>
                      </p>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {connectionStatus === 'idle' && (
                        <Button variant="primary" size="lg" onClick={handleRegister}>
                          连接到 Relay 服务器
                        </Button>
                      )}
                      {connectionStatus === 'connecting' && (
                        <Button variant="primary" size="lg" disabled>
                          连接中…
                        </Button>
                      )}
                      {connectionStatus === 'error' && (
                        <Button variant="primary" size="lg" onClick={handleRegister}>
                          重试连接
                        </Button>
                      )}
                      {(connectionStatus === 'idle' || connectionStatus === 'error') && (
                        <Button variant="outline" size="lg" onClick={() => setActiveTab('settings')}>
                          打开设置
                        </Button>
                      )}
                      {connectionStatus === 'connected' && (
                        <Button variant="danger" size="lg" onClick={handleDisconnect}>
                          {Icons.disconnect}
                          断开连接
                        </Button>
                      )}
                    </div>
                  </div>
                </section>

                {/* 第二层：生成连接码（仅已连接可用） */}
                {connectionStatus === 'connected' && (
                  <section
                    aria-labelledby="pin-section-heading"
                    className="bg-surface-raised rounded-xl p-6 mb-6 shadow-xs shadow-black/5 dark:shadow-none"
                  >
                    <h3 id="pin-section-heading" className="text-lg font-semibold text-foreground">
                      生成连接码
                    </h3>
                    <p className="mt-1 mb-5 text-sm text-muted-foreground">
                      生成一次性 PIN 码（5 分钟内有效），让远程设备通过浏览器连接到此电脑。
                    </p>

                    <Button
                      variant="primary"
                      size="lg"
                      onClick={handleGeneratePin}
                      disabled={isGeneratingPin}
                    >
                      {isGeneratingPin
                        ? '生成中…'
                        : generatedPin || pinExpired
                          ? '重新生成连接码'
                          : '生成连接码'}
                    </Button>

                    {pinError && (
                      <div role="alert" className="mt-3 flex items-center gap-2 text-sm text-danger-text">
                        <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
                        <span>{pinError}</span>
                      </div>
                    )}

                    {pinExpired && !generatedPin && (
                      <div role="status" className="mt-3 flex items-center gap-2 text-sm text-warning">
                        <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
                        <span>连接码已过期，已清除失效数字，请重新生成。</span>
                      </div>
                    )}

                    {generatedPin && (
                      <div ref={pinDisplayRef} className="mt-5 rounded-sm overflow-hidden border border-success/40 bg-success/5">
                        {/* 状态栏 */}
                        <div className="flex items-center justify-between px-4 py-2.5 bg-success/10 border-b border-success/20">
                          <div className="flex items-center gap-1.5 text-success text-xs font-semibold tracking-wide">
                            <span className="w-1.5 h-1.5 rounded-full bg-success inline-block animate-pulse" aria-hidden="true" />
                            一次性连接码已就绪
                          </div>
                          {pinTimeLeft !== null && (
                            <span className={`text-xs font-mono tabular-nums ${pinTimeLeft <= 60 ? 'text-danger-text font-semibold' : 'text-muted-foreground'}`}>
                              {pinTimeLeft <= 60
                                ? `即将失效 ${pinTimeLeft}s`
                                : `${Math.floor(pinTimeLeft / 60)}:${String(pinTimeLeft % 60).padStart(2, '0')} 后失效`}
                            </span>
                          )}
                        </div>
                        {/* PIN 码主体 */}
                        <div className="px-6 py-5 text-center">
                          <p className="text-xs text-muted-foreground uppercase tracking-widest mb-4">
                            在浏览器中输入以下连接码
                          </p>
                          <div className="flex items-center justify-center gap-3 mb-5">
                            <span className="text-3xl font-mono font-bold tracking-[0.15em] text-success bg-success/10 border border-success/30 rounded-lg px-4 py-2 select-all">
                              {generatedPin.slice(0, 4)}
                            </span>
                            <span className="text-2xl text-muted-foreground/60 font-light select-none" aria-hidden="true">
                              —
                            </span>
                            <span className="text-3xl font-mono font-bold tracking-[0.15em] text-success bg-success/10 border border-success/30 rounded-lg px-4 py-2 select-all">
                              {generatedPin.slice(4)}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={handleCopyPin}
                            className={`inline-flex items-center gap-2 px-5 py-2 rounded-lg text-sm font-medium transition-colors ${
                              copiedPin
                                ? 'bg-success text-success-foreground'
                                : 'border border-success/40 bg-surface-raised text-success hover:border-success/60 hover:bg-surface-hover'
                            }`}
                          >
                            {copiedPin ? Icons.check : Icons.copy}
                            {copiedPin ? '已复制！' : '复制连接码'}
                          </button>
                          {pinCopyError && (
                            <p role="alert" className="mt-2 text-xs text-danger-text">
                              {pinCopyError}
                            </p>
                          )}
                          <span role="status" aria-live="polite" className="sr-only">
                            {copiedPin ? '连接码已复制到剪贴板' : ''}
                          </span>
                          <p className="mt-2 text-xs text-muted-foreground">
                            此连接码仅可使用一次，过期后请重新生成。
                          </p>
                        </div>
                      </div>
                    )}
                  </section>
                )}

                {/* 第三层：辅助诊断信息，默认折叠，不占据首屏 */}
                <details className="group bg-surface-raised rounded-xl shadow-xs shadow-black/5 dark:shadow-none">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-4 rounded-xl px-6 py-4 hover:bg-surface-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface-canvas [&::-webkit-details-marker]:hidden">
                    <div>
                      <h3 className="text-base font-semibold text-foreground">主机信息与诊断</h3>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        版本、本机信息、延迟与中继检查结果
                      </p>
                    </div>
                    <ChevronDown
                      className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                      aria-hidden="true"
                    />
                  </summary>
                  <div className="border-t border-border/60 px-6 pb-6 pt-5">
                    <div className="grid gap-x-10 gap-y-6 md:grid-cols-2">
                      <section>
                        <h4 className="text-xs font-semibold tracking-wider text-muted-foreground">
                          连接诊断
                        </h4>
                        <DataList className="mt-3">
                          <DataRow
                            label="中继可达性"
                            value={
                              <StatusDot
                                status={relayInfo.reachable ? 'online' : 'error'}
                                label={relayInfo.reachable ? '可达' : '不可达'}
                              />
                            }
                            hint={relayInfo.error}
                          />
                          <DataRow
                            label="最近检查"
                            numeric
                            value={relayCheckedAt ? formatCheckTime(relayCheckedAt) : '—'}
                          />
                          <DataRow
                            label="延迟"
                            numeric
                            value={
                              connectionStatus === 'connected'
                                ? latency > 0
                                  ? `${latency} ms`
                                  : '< 1 ms'
                                : '—'
                            }
                          />
                          {lrStatus !== 'stopped' && (
                            <DataRow
                              label="本地 Relay"
                              value={
                                <StatusDot
                                  status={
                                    lrStatus === 'running'
                                      ? 'online'
                                      : lrStatus === 'starting'
                                        ? 'connecting'
                                        : 'error'
                                  }
                                  label={
                                    lrStatus === 'running'
                                      ? '运行中'
                                      : lrStatus === 'starting'
                                        ? '启动中'
                                        : '异常'
                                  }
                                />
                              }
                            />
                          )}
                        </DataList>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="mt-3 px-0"
                          onClick={() => void refreshRelayInfo()}
                        >
                          重新检查
                        </Button>
                      </section>

                      <section>
                        <h4 className="text-xs font-semibold tracking-wider text-muted-foreground">
                          版本
                        </h4>
                        <DataList className="mt-3">
                          <DataRow
                            label="桌面端"
                            mono
                            value={`v${systemInfo?.appVersion || '—'}`}
                          />
                          <DataRow
                            label="服务器"
                            mono
                            value={relayInfo.version ? `v${relayInfo.version}` : '—'}
                            hint={relayInfo.reachable === false ? '中继不可达' : undefined}
                          />
                          <DataRow
                            label="Web 端"
                            mono
                            value={webVersion ? `v${webVersion}` : '—'}
                            hint={webVersion ? undefined : '暂无 Web 端连接'}
                          />
                        </DataList>
                      </section>

                      <section>
                        <h4 className="text-xs font-semibold tracking-wider text-muted-foreground">
                          本机
                        </h4>
                        <DataList className="mt-3">
                          <DataRow
                            label="主机名"
                            mono
                            value={systemInfo?.hostname || '—'}
                            title={systemInfo?.hostname}
                          />
                          <DataRow
                            label="系统"
                            value={
                              systemInfo
                                ? `${getPlatformName(systemInfo.platform)} ${systemInfo.arch}`
                                : '—'
                            }
                            hint={systemInfo?.osVersion || undefined}
                          />
                        </DataList>
                      </section>
                    </div>
                  </div>
                </details>
              </>
            )}
          </div>
        )}

        {/* === 共享目录页 === */}
        {activeTab === 'dirs' && (
          <div className="p-8">
            <PageHeader
              title="共享目录"
              subtitle="管理远程设备可访问的目录。只读权限可浏览与预览，允许下载权限可下载原文件。"
              actions={
                !isLoading && directories.length > 0 ? (
                  <Button
                    variant="primary"
                    size="md"
                    onClick={handleAddDirectory}
                  >
                    <Plus className="size-4" aria-hidden="true" />
                    添加目录
                  </Button>
                ) : undefined
              }
            />

            {directoryError && directoryError.dirId === null && (
              <div
                role="alert"
                className="mb-4 flex items-start gap-2 rounded-lg border border-destructive/40 bg-surface-danger/10 px-3 py-2 text-sm text-danger-text"
              >
                <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span>{directoryError.message}</span>
              </div>
            )}

            {isLoading ? (
              // 目录列表骨架屏
              <div className="space-y-3">
                {[...Array(3)].map((_, i) => (
                  <div key={i} className="bg-surface-raised rounded-xl p-5 flex items-center justify-between">
                    <div className="flex items-center gap-3 flex-1">
                      <Skeleton className="w-10 h-10 rounded-lg" />
                      <div className="space-y-2 flex-1">
                        <Skeleton className="h-4 w-3/4" />
                        <Skeleton className="h-3 w-1/3" />
                      </div>
                    </div>
                    <div className="flex gap-2">
                      <Skeleton className="h-8 w-16" />
                      <Skeleton className="h-8 w-16" />
                    </div>
                  </div>
                ))}
              </div>
            ) : directories.length === 0 ? (
              <div className="rounded-xl border border-border/60 bg-surface-raised">
                <EmptyState
                  icon={<FolderOpen aria-hidden="true" />}
                  title="尚未添加共享目录"
                  description="添加一个本机目录后，远程设备才能浏览其中的文件。只读权限仅可浏览与预览，允许下载权限可下载原文件。"
                  action={
                    <Button variant="primary" size="md" onClick={handleAddDirectory}>
                      <Plus className="size-4" aria-hidden="true" />
                      添加共享目录
                    </Button>
                  }
                />
              </div>
            ) : (
              <>
                <div className="space-y-3">
                  {directories.map((dir: any) => {
                    const displayName = getDirectoryDisplayName(dir);
                    const isDownload = dir.permission === 'download';
                    const isEditing = editingAlias === dir.id;
                    const isConfirmingRemove = pendingRemoveId === dir.id;
                    const isRemoving = removingId === dir.id;
                    const isUpdatingPermission = updatingPermissionId === dir.id;
                    const isSavingAlias = savingAliasId === dir.id;
                    const rowError = directoryError && directoryError.dirId === dir.id
                      ? directoryError.message
                      : null;
                    return (
                      <div key={dir.id} className="bg-surface-raised rounded-lg p-4">
                        <div className="flex items-start justify-between gap-4">
                          <div className="flex items-start gap-4 min-w-0 flex-1">
                            {/* 目录图标 */}
                            <div className="size-10 rounded-lg bg-surface-subtle flex items-center justify-center shrink-0">
                              <FolderOpen className="w-5 h-5 text-muted-foreground" aria-hidden="true" />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <p
                                  className="text-sm font-medium text-foreground truncate max-w-full"
                                  title={displayName}
                                >
                                  {displayName}
                                </p>
                                <Badge tone={isDownload ? 'info' : 'neutral'}>
                                  {isDownload ? '允许下载' : '只读'}
                                </Badge>
                              </div>
                              {isEditing ? (
                                <div className="mt-2">
                                  <div className="flex items-center gap-2">
                                    <Input
                                      type="text"
                                      value={aliasValue}
                                      maxLength={64}
                                      onChange={(e) => {
                                        setAliasValue(e.target.value);
                                        if (aliasError) setAliasError('');
                                      }}
                                      placeholder="输入别名（最多 64 个字符）…"
                                      aria-label={`「${displayName}」的别名`}
                                      className="h-8 w-full max-w-64 text-xs"
                                      autoFocus
                                      disabled={isSavingAlias}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') {
                                          e.preventDefault();
                                          handleSaveAlias(dir.id);
                                        }
                                        if (e.key === 'Escape') {
                                          e.preventDefault();
                                          handleCancelAliasEdit();
                                        }
                                      }}
                                    />
                                    <IconButton
                                      icon={Icons.check}
                                      label={isSavingAlias ? '保存中…' : '保存别名'}
                                      disabled={isSavingAlias}
                                      onClick={() => handleSaveAlias(dir.id)}
                                    />
                                    <IconButton
                                      icon={<X className="w-4 h-4" aria-hidden="true" />}
                                      label="取消编辑别名"
                                      disabled={isSavingAlias}
                                      onClick={handleCancelAliasEdit}
                                    />
                                  </div>
                                  {aliasError && (
                                    <p role="alert" className="mt-1 text-xs text-danger-text">
                                      {aliasError}
                                    </p>
                                  )}
                                </div>
                              ) : (
                                <div className="mt-1 flex items-center gap-1 min-w-0">
                                  <p
                                    className="font-mono text-xs text-muted-foreground truncate"
                                    title={dir.path}
                                  >
                                    {dir.path}
                                  </p>
                                  <IconButton
                                    icon={Icons.copy}
                                    label={`复制「${displayName}」的完整路径`}
                                    className="size-7"
                                    onClick={() => handleCopyDirectoryPath(dir)}
                                  />
                                </div>
                              )}
                              {rowError && (
                                <p role="alert" className="mt-2 text-xs text-danger-text">
                                  {rowError}
                                </p>
                              )}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-2 ml-4">
                            {isConfirmingRemove ? (
                              <div
                                role="group"
                                aria-label={`确认移除「${displayName}」`}
                                className="flex flex-wrap items-center justify-end gap-2"
                                onKeyDown={(e) => {
                                  if (e.key === 'Escape' && !isRemoving) {
                                    e.stopPropagation();
                                    setPendingRemoveId(null);
                                    setTimeout(() => removeTriggerRefs.current.get(dir.id)?.focus(), 0);
                                  }
                                }}
                              >
                                <p className="text-xs text-danger-text max-w-64">
                                  移除后，远端设备下一次访问将无法继续读取该目录。
                                </p>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  autoFocus
                                  disabled={isRemoving}
                                  onClick={() => {
                                    setPendingRemoveId(null);
                                    setTimeout(() => removeTriggerRefs.current.get(dir.id)?.focus(), 0);
                                  }}
                                >
                                  取消
                                </Button>
                                <Button
                                  variant="danger"
                                  size="sm"
                                  disabled={isRemoving}
                                  onClick={() => handleRemoveDirectory(dir)}
                                >
                                  {isRemoving ? '移除中…' : '确认移除'}
                                </Button>
                              </div>
                            ) : (
                              <>
                                <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                                  <span>权限</span>
                                  <select
                                    value={dir.permission}
                                    aria-label={`更改「${displayName}」的远端权限`}
                                    disabled={isUpdatingPermission}
                                    onChange={(e) => handleUpdatePermission(dir, e.target.value)}
                                    className="h-8 px-3 bg-surface-subtle border border-transparent rounded-sm text-sm text-foreground disabled:opacity-60 focus:border-accent-border/30 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring"
                                  >
                                    <option value="readonly">只读</option>
                                    <option value="download">允许下载</option>
                                  </select>
                                </label>
                                {isUpdatingPermission && (
                                  <span role="status" className="text-xs text-muted-foreground">
                                    保存中…
                                  </span>
                                )}
                                <IconButton
                                  icon={Icons.edit}
                                  label={`编辑「${displayName}」的别名`}
                                  disabled={isUpdatingPermission}
                                  onClick={() => handleEditAlias(dir)}
                                />
                                <IconButton
                                  icon={Icons.trash}
                                  tone="danger"
                                  label={`移除「${displayName}」`}
                                  disabled={isUpdatingPermission}
                                  ref={(el) => {
                                    if (el) removeTriggerRefs.current.set(dir.id, el);
                                    else removeTriggerRefs.current.delete(dir.id);
                                  }}
                                  onClick={() => {
                                    setPendingRemoveId(dir.id);
                                    setEditingAlias(null);
                                  }}
                                />
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* 低频危险操作与主操作分离，避免误触 */}
                <section
                  aria-labelledby="dirs-danger-zone-heading"
                  className="mt-8 rounded-xl border border-destructive/30 bg-surface-raised p-5"
                >
                  <h3 id="dirs-danger-zone-heading" className="text-sm font-semibold text-foreground">
                    危险操作
                  </h3>
                  <p className="mt-1 text-xs text-muted-foreground">
                    清空全部共享目录后，远端设备将无法再访问这些目录。此操作不可撤销。
                  </p>
                  {showClearAllConfirm ? (
                    <div
                      role="group"
                      aria-label="确认清空全部共享目录"
                      className="mt-3 flex flex-wrap items-center gap-2"
                      onKeyDown={(e) => {
                        if (e.key === 'Escape' && !isClearingAll) {
                          e.stopPropagation();
                          setShowClearAllConfirm(false);
                          setTimeout(() => clearAllTriggerRef.current?.focus(), 0);
                        }
                      }}
                    >
                      <p className="text-sm text-danger-text">
                        确认清空全部 {directories.length} 个共享目录？
                      </p>
                      <Button
                        variant="ghost"
                        size="sm"
                        autoFocus
                        disabled={isClearingAll}
                        onClick={() => {
                          setShowClearAllConfirm(false);
                          setTimeout(() => clearAllTriggerRef.current?.focus(), 0);
                        }}
                      >
                        取消
                      </Button>
                      <Button
                        variant="danger"
                        size="sm"
                        disabled={isClearingAll}
                        onClick={handleClearAllDirectories}
                      >
                        {isClearingAll ? '清空中…' : '确认清空全部目录'}
                      </Button>
                    </div>
                  ) : (
                    <Button
                      ref={clearAllTriggerRef}
                      variant="danger"
                      size="sm"
                      className="mt-3"
                      onClick={() => setShowClearAllConfirm(true)}
                    >
                      {Icons.trash}
                      清空全部目录
                    </Button>
                  )}
                </section>
              </>
            )}
          </div>
        )}

        {/* === 客户端列表页 === */}
        {activeTab === 'clients' && <ClientsPage />}

        {/* === 消息页 === */}
        {activeTab === 'messages' && (
          <MessagesPage
            unreadMap={unreadByClient}
            onSelectClient={clearUnreadForClient}
            onActiveClientChange={handleActiveMessageClientChange}
            incomingMessage={latestIncoming}
          />
        )}

        {/* === 安全审计页 === */}
        {activeTab === 'security' && <SecurityLogs onConfigureRelay={() => setActiveTab('settings')} />}

        {/* === 设置页 === */}
        {activeTab === 'settings' && <SettingsPage />}
      </main>
      </div>

      {/* ===== 首次启动模态框 ===== */}
      {showFirstLaunchModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs"
          onClick={(e) => { if (e.target === e.currentTarget) handleCloseFirstLaunchModal(false); }}>
          <div
            ref={firstLaunchDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="first-launch-title"
            className="bg-card rounded-xl shadow-2xl border border-border p-8 w-full max-w-md mx-4"
            onKeyDown={(event) => {
              // 焦点圈闭：role=dialog + aria-modal 宣告了模态，Tab 不应逃到背景
              if (event.key !== 'Tab') return;
              const container = firstLaunchDialogRef.current;
              if (!container) return;
              const focusable = Array.from(
                container.querySelectorAll<HTMLElement>(
                  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
                ),
              ).filter((el) => el.offsetParent !== null);
              if (focusable.length === 0) return;
              const first = focusable[0];
              const last = focusable[focusable.length - 1];
              if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
              } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
              }
            }}
          >
            <h2 id="first-launch-title" className="text-xl font-bold mb-1">欢迎使用 RemoteBridge</h2>
            <p className="text-sm text-muted-foreground mb-6">
              桌面端 Host Agent 已就绪。请先连接一个 Relay 服务器（自托管或他人提供的地址），随后即可生成连接码供网页端使用。
            </p>

            {/* 连接引导：默认安装包不内置本地 Relay */}
            <div className="bg-secondary/60 rounded-xl p-4 mb-6">
              <p className="text-sm font-medium mb-1">连接 Relay 后即可生成连接码</p>
              <p className="text-xs text-muted-foreground leading-relaxed">
                在「设置 → 连接」中填写 Relay 地址。本地 Relay 属于可选高级能力，默认不随安装包内置或自动启动。
              </p>
            </div>

            {/* 按钮区 */}
            <div className="flex gap-3">
              <button
                onClick={() => handleCloseFirstLaunchModal(true)}
                className="flex-1 py-2.5 bg-primary hover:bg-primary/90 rounded-lg text-sm font-medium transition-colors"
              >
                去设置配置连接
              </button>
              <button
                onClick={() => handleCloseFirstLaunchModal(false)}
                className="px-5 py-2.5 bg-secondary hover:bg-secondary/80 rounded-lg text-sm text-muted-foreground transition-colors"
              >
                稍后
              </button>
            </div>
          </div>
        </div>
      )}
      <ToastContainer />
    </div>
  );
}
