import { useState, useEffect, useCallback, useRef } from 'react';
import {
  Link2,
  FolderOpen,
  Users,
  MessageSquare,
  ShieldCheck,
  Settings,
  Check,
  ArrowRight,
  Monitor,
  Download,
  X,
} from 'lucide-react';
import { ElectronAPI, SettingsData, UpdateStatus } from '../preload/index';
import { applyTheme } from './theme';
import SecurityLogs from './pages/SecurityLogs';
import MessagesPage from './pages/Messages';
import ClientsPage from './pages/Clients';
import SettingsPage from './pages/Settings';
import HostStatusPage from './pages/HostStatus';
import DirectoriesPage from './pages/Directories';
import type {
  HostConnectionStatus,
  HostSystemInfo,
  LocalRelayStatus,
  RelayServerInfo,
} from './pages/HostStatus';
import { getPlatformName } from './format';
import {
  Badge,
  Button,
  ConfirmDialog,
  Dialog,
  DataList,
  DataRow,
  EmptyState,
  IconButton,
  Input,
  PageHeader,
  Skeleton,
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
  onDownload: () => Promise<unknown> | void;
  onInstall: () => void;
  onDismiss: (version: string) => void;
}) {
  const [downloadPending, setDownloadPending] = useState(false);
  const downloadPendingRef = useRef(false);
  const [confirmInstall, setConfirmInstall] = useState(false);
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

  useEffect(() => {
    if (status.state !== 'available') {
      downloadPendingRef.current = false;
      setDownloadPending(false);
    }
  }, [status.state]);

  useEffect(() => {
    if (!downloadPending) return;
    const timer = setTimeout(() => {
      downloadPendingRef.current = false;
      setDownloadPending(false);
    }, 8000);
    return () => clearTimeout(timer);
  }, [downloadPending]);

  if (status.state === 'available' && status.version !== dismissedVersion) {
    return (
      <div className="flex items-center gap-3 border-b border-accent-border/20 bg-accent-surface/10 px-4 py-2 text-sm">
        <Download className="size-4 shrink-0 text-accent-text" aria-hidden="true" />
        <span className="text-foreground">
          发现新版本 <span className="font-semibold">v{status.version}</span>
        </span>
        <button
          disabled={downloadPending}
          onClick={() => {
            if (downloadPendingRef.current) return;
            downloadPendingRef.current = true;
            setDownloadPending(true);
            Promise.resolve(onDownload()).catch(() => {
              downloadPendingRef.current = false;
              setDownloadPending(false);
            });
          }}
          className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-sm bg-accent-solid px-3 text-xs font-medium text-primary-foreground transition-colors hover:brightness-110 active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-60"
        >
          <Download className="size-3.5" aria-hidden="true" />
          {downloadPending ? '正在准备下载…' : '下载更新'}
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
      <>
        <div className="flex items-center gap-3 border-b border-success/20 bg-success/10 px-4 py-2 text-sm">
          <Check className="size-4 shrink-0 text-success" aria-hidden="true" />
          <span className="text-foreground">
            v<span className="font-semibold">{status.version}</span> 已下载完毕，重启即可完成升级
          </span>
          <button
            onClick={() => setConfirmInstall(true)}
            className="ml-auto inline-flex h-8 items-center rounded-sm bg-success px-3 text-xs font-medium text-success-foreground transition-colors hover:brightness-110 active:scale-[0.96]"
          >
            立即安装
          </button>
          {closeButton(status.version)}
        </div>
        {confirmInstall && (
          <ConfirmDialog
            title={`重启并安装 v${status.version}？`}
            description="安装期间应用会短暂退出并重启，当前未发送的输入请先确认已处理。后台共享与连接将在重启后自动恢复。"
            confirmLabel="退出并安装"
            onConfirm={() => {
              setConfirmInstall(false);
              onInstall();
            }}
            onCancel={() => setConfirmInstall(false)}
          />
        )}
      </>
    );
  }

  // idle / checking / not-available / error：不显示横幅
  return null;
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
  settings: <Settings className="w-5 h-5" aria-hidden="true" />,
};

export default function App() {
  const [systemInfo, setSystemInfo] = useState<HostSystemInfo | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<HostConnectionStatus>('idle');
  const [generatedPin, setGeneratedPin] = useState('');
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
  const [latency, setLatency] = useState(0);
  const [lastPongAt, setLastPongAt] = useState<number | null>(null);
  const [relayUrl, setRelayUrl] = useState('');
  const [connectionError, setConnectionError] = useState<string | null>(null);
  // 用户主动点「断开连接」时为 true：此时收到 disconnected 是预期结果，回到 idle 而非自动重连
  const userDisconnectRef = useRef(false);
  const connectionStatusRef = useRef<HostConnectionStatus>('idle');
  connectionStatusRef.current = connectionStatus;
  const mainContentRef = useRef<HTMLElement>(null);
  const prevActiveTabRef = useRef(activeTab);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>({ state: 'idle' });
  // 用户手动关闭过的更新版本号：同一版本不再弹横幅，出现更新的版本时重新提示
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(null);
  // 中继服务端信息（版本/实例 ID）：来自 /health，主进程内 60s 缓存
  const [relayInfo, setRelayInfo] = useState<RelayServerInfo>(
    { reachable: true },
  );
  // 最近一次中继检查完成的时刻，用于诊断区显示检查时间
  const [relayCheckedAt, setRelayCheckedAt] = useState<number | null>(null);
  const [lrStatus, setLrStatus] = useState<LocalRelayStatus>('stopped');
  const [showFirstLaunchModal, setShowFirstLaunchModal] = useState(false);

  // 检测是否首次启动：首启时若已经自动连上 Relay，就不再弹出「请先连接」引导
  useEffect(() => {
    const firstLaunch = window.electronAPI.isFirstLaunch?.();
    if (!firstLaunch) return;
    Promise.all([
      firstLaunch,
      window.electronAPI.getRelayStatus?.().catch(() => null) ?? Promise.resolve(null),
    ])
      .then(([isFirst, relay]) => {
        if (!isFirst) return;
        if (relay?.connected) {
          void window.electronAPI.markFirstLaunchDone?.().catch(() => {});
          return;
        }
        setShowFirstLaunchModal(true);
      })
      .catch(() => {});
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

  // 应用持久化的主题与中继地址（设置页保存时也会即时切换）
  useEffect(() => {
    window.electronAPI.getSettings?.()
      .then((s: SettingsData) => {
        applyTheme(s.theme);
        if (s?.relayUrl) setRelayUrl(s.relayUrl);
      })
      .catch(() => {});
  }, []);

  // 页面切换后把焦点移到主内容区并滚回顶部（首次挂载不动焦点，保证「跳到主要内容」是首个 Tab 落点）
  useEffect(() => {
    if (prevActiveTabRef.current === activeTab) return;
    prevActiveTabRef.current = activeTab;
    mainContentRef.current?.scrollTo?.({ top: 0 });
    mainContentRef.current?.focus?.({ preventScroll: true });
  }, [activeTab]);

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

  // 初始化时查询当前连接状态（主进程启动时会自动连接 Relay；仍在建连时展示「连接中」而非「未连接」）
  useEffect(() => {
    window.electronAPI.getRelayStatus?.()
      .then((status: { connected: boolean; connecting?: boolean; lastPongAt?: number | null }) => {
        if (status?.connected) {
          setConnectionStatus('connected');
          if (status.lastPongAt) setLastPongAt(status.lastPongAt);
        } else if (status?.connecting) {
          setConnectionStatus('connecting');
        }
      })
      .catch(() => {});
  }, []);

  // 监听连接状态
  useEffect(() => {
    const unsubConnection = window.electronAPI.onConnectionStatus((data: any) => {
      const raw: string = data?.status ?? 'disconnected';
      let next: HostConnectionStatus;
      if (raw === 'connected') next = 'connected';
      else if (raw === 'connecting') next = 'connecting';
      else if (raw === 'reconnecting' || raw === 'auth_recovering') next = raw;
      else if (raw === 'error') next = 'error';
      // 主进程只在用户主动断开时推送 disconnected（非主动掉线推 reconnecting），
      // 直接归一为 idle，避免多次断开通知间隔内 ref 被提前复位而误判成自动重连。
      else next = raw === 'disconnected' || userDisconnectRef.current ? 'idle' : 'reconnecting';

      userDisconnectRef.current = false;
      setConnectionStatus(next);
      setConnectionError(next === 'error' && typeof data?.error === 'string' ? data.error : null);

      if (next === 'connected') {
        userDisconnectRef.current = false;
        // 连接（或重连）成功后立即刷新客户端列表，不等下一次 10s 轮询
        refreshClients();
        setPinExpired(false);
      } else if (next === 'idle' || next === 'error') {
        // 彻底断开或失败时清除旧 PIN，避免用户拿到失效连接码；
        // 短暂的 reconnecting / connecting 保留原 PIN 与页面上下文，重连成功即可继续用
        setGeneratedPin('');
        setPinError('');
        setPinCopyError('');
        setPinExpiresAt(null);
        setPinExpired(false);
        setCopiedPin(false);
      }
    });

    const unsubClientJoined = window.electronAPI.onClientJoined(() => {
      refreshClients();
    });

    const unsubNewMessage = window.electronAPI.onNewMessage((data: any) => {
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
      // 使用返回的取消函数精确移除自身监听，避免抹掉其它组件的同频道订阅
      if (typeof unsubConnection === 'function') unsubConnection();
      if (typeof unsubClientJoined === 'function') unsubClientJoined();
      if (typeof unsubNewMessage === 'function') unsubNewMessage();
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

  // 轮询延迟与最后心跳时间
  useEffect(() => {
    if (connectionStatus !== 'connected') {
      setLatency(0);
      return;
    }
    const sample = async () => {
      try {
        const rtt = await window.electronAPI.getRelayLatency();
        setLatency(rtt);
      } catch {}
      try {
        const status = await window.electronAPI.getRelayStatus?.();
        if (status?.lastPongAt) setLastPongAt(status.lastPongAt);
      } catch {}
    };
    void sample();
    const interval = setInterval(sample, 3000);
    return () => clearInterval(interval);
  }, [connectionStatus]);

  // 订阅更新状态推送 + 启动时同步当前状态
  useEffect(() => {
    window.electronAPI.getUpdateStatus?.().then(setUpdateStatus).catch(() => {});
    const unsubscribe = window.electronAPI.onUpdateStatus?.((s: UpdateStatus) => setUpdateStatus(s));
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, []);

  const handleDownloadUpdate = () => { window.electronAPI.downloadUpdate?.().catch(() => {}); };
  const handleInstallUpdate = () => { window.electronAPI.installUpdate?.(); };

  // 注册 Host
  const handleRegister = async () => {
    userDisconnectRef.current = false;
    setConnectionStatus('connecting');
    setConnectionError(null);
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
    userDisconnectRef.current = true;
    try {
      await window.electronAPI.disconnectRelay?.();
    } catch (err) {
      console.error('断开连接失败:', err);
    }
    userDisconnectRef.current = false;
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

  // PIN 生成后滚动到展示区域完全可见（尊重系统减少动态效果偏好）
  useEffect(() => {
    if (generatedPin && pinDisplayRef.current) {
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      pinDisplayRef.current.scrollIntoView?.({ behavior: reduced ? 'auto' : 'smooth', block: 'nearest' });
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

  // 托盘「生成连接码」动作：切回连接状态页；仅在已连接 Relay 时生成（菜单本身也已禁用未连接项）
  useEffect(() => {
    const unsub = window.electronAPI.onTrayGeneratePin?.(() => {
      setActiveTab('home');
      if (connectionStatusRef.current === 'connected') {
        void handleGeneratePinRef.current();
      }
    });
    return () => {
      if (typeof unsub === 'function') unsub();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleGeneratePinRef = useRef(handleGeneratePin);
  handleGeneratePinRef.current = handleGeneratePin;

  // 桌面快捷键：Ctrl/Cmd + 1..6 切换主导航，Ctrl/Cmd + , 打开设置（macOS/Windows 通用惯例）
  useEffect(() => {
    const tabs = ['home', 'dirs', 'clients', 'messages', 'security', 'settings'] as const;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (event.key === ',') {
        event.preventDefault();
        setActiveTab('settings');
        return;
      }
      const digit = Number(event.key);
      if (Number.isInteger(digit) && digit >= 1 && digit <= tabs.length) {
        event.preventDefault();
        setActiveTab(tabs[digit - 1]);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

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
  return (
    <div className="flex flex-col h-screen bg-background text-foreground">
      {/* 键盘用户首选跳转链接：侧栏有 6 个导航按钮，跳过它直接到主内容 */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-accent-solid focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:shadow-lg"
      >
        跳到主要内容
      </a>
      <div className="sr-only" aria-live="polite" aria-atomic="true" role="status">
        {connectionStatus === 'connected' && '已连接到 Relay 服务器'}
        {connectionStatus === 'connecting' && '正在连接 Relay'}
        {connectionStatus === 'reconnecting' && '连接中断，正在自动重连'}
        {connectionStatus === 'auth_recovering' && '正在恢复主机身份凭证'}
        {connectionStatus === 'error' && `连接失败${connectionError ? `：${connectionError}` : ''}`}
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
          <p className="text-xl font-bold text-accent-text">RemoteBridge</p>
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

        {/* 底部常驻主机存在感（Persistent Host Presence）：离开「连接状态」页后仍能
            一眼确认本机服务在运行、Relay 连接状态与活跃会话数；不在主导航 nav 内，避免污染导航 Tab 顺序 */}
        <div className="px-4 pb-2">
          <button
            type="button"
            onClick={() => setActiveTab('home')}
            title="查看主机连接详情"
            className="w-full rounded-sm bg-surface-raised/60 px-3 py-2.5 text-left transition-colors hover:bg-surface-raised focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring"
          >
            <div className="flex items-center gap-2 text-xs">
              <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden="true" />
              <span className="text-muted-foreground">本机服务</span>
              <span className="ml-auto text-foreground">运行中</span>
            </div>
            <div className="mt-1.5 flex items-center gap-2 text-xs">
              <span
                className={`size-1.5 shrink-0 rounded-full ${
                  connectionStatus === 'connected' ? 'bg-success'
                    : connectionStatus === 'idle' ? 'bg-muted-foreground/40'
                      : connectionStatus === 'error' ? 'bg-destructive' : 'bg-warning'
                }`}
                aria-hidden="true"
              />
              <span className="text-muted-foreground">中继</span>
              <span className={`ml-auto ${
                connectionStatus === 'connected' ? 'text-foreground'
                  : connectionStatus === 'error' ? 'text-danger-text' : 'text-warning'
              }`}>
                {connectionStatus === 'connected' ? '已连接'
                  : connectionStatus === 'connecting' ? '连接中'
                    : connectionStatus === 'reconnecting' ? '重连中'
                      : connectionStatus === 'auth_recovering' ? '恢复中'
                        : connectionStatus === 'error' ? '异常' : '未连接'}
              </span>
            </div>
            <div className="mt-1.5 flex items-center gap-2 text-xs">
              <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground/40" aria-hidden="true" />
              <span className="text-muted-foreground">活跃会话</span>
              <span className="ml-auto tabular-nums text-foreground">{onlineClientCount}</span>
            </div>
            {connectionStatus === 'connected' && generatedPin && pinTimeLeft !== null && (
              <p className="mt-1.5 text-[11px] tabular-nums text-accent-text">
                连接码有效中 · 剩 {Math.floor(pinTimeLeft / 60)}:{String(pinTimeLeft % 60).padStart(2, '0')}
              </p>
            )}
          </button>
        </div>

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

      <main ref={mainContentRef} id="main-content" tabIndex={-1} className="flex-1 overflow-auto bg-surface-canvas focus:outline-hidden">
        {/* === 连接状态页 === */}
        {activeTab === 'home' && (
          <HostStatusPage
            isLoading={isLoading}
            connectionStatus={connectionStatus}
            onlineClientCount={onlineClientCount}
            totalClients={clients.length}
            systemInfo={systemInfo}
            webVersion={webVersion}
            relay={{
              info: relayInfo,
              checkedAt: relayCheckedAt,
              latency,
              localRelayStatus: lrStatus,
              relayUrl,
              lastPongAt,
              onRefresh: refreshRelayInfo,
            }}
            pin={{
              value: generatedPin,
              expired: pinExpired,
              error: pinError,
              copyError: pinCopyError,
              copied: copiedPin,
              timeLeft: pinTimeLeft,
              generating: isGeneratingPin,
              displayRef: pinDisplayRef,
              onGenerate: handleGeneratePin,
              onCopy: handleCopyPin,
            }}
            onRegister={handleRegister}
            onDisconnect={handleDisconnect}
            onOpenSettings={() => setActiveTab('settings')}
          />
        )}

        {/* === 共享目录页 === */}
        {activeTab === 'dirs' && <DirectoriesPage isLoading={isLoading} />}

        {/* === 客户端列表页 === */}
        {activeTab === 'clients' && <ClientsPage onViewSecurityAudit={() => setActiveTab('security')} />}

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
        <Dialog
          onClose={() => { void handleCloseFirstLaunchModal(false); }}
          labelledBy="first-launch-title"
          className="p-8"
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
            <Button
              variant="primary"
              size="lg"
              className="flex-1"
              onClick={() => handleCloseFirstLaunchModal(true)}
            >
              去设置配置连接
            </Button>
            <Button
              variant="secondary"
              size="lg"
              onClick={() => handleCloseFirstLaunchModal(false)}
            >
              稍后
            </Button>
          </div>
        </Dialog>
      )}
      <ToastContainer />
    </div>
  );
}
