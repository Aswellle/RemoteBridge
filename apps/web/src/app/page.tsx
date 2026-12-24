'use client';

import { useState, useEffect, useRef, useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { motion } from 'framer-motion';
import { Shield, Monitor, Loader2, Clock, ChevronRight, History, Copy, Check, X, AlertCircle } from 'lucide-react';
import { toast } from 'sonner';
import { useAppStore, HostHistoryEntry } from '@/store/app-store';
import { initTheme } from '@/lib/theme';
import { describeConnectError } from '@/lib/connect-error';

const PIN_LENGTH = 8;

/** 连接码规范化：只保留字母数字并转大写，截断到 8 位；显示分组仅用于排版 */
function normalizePin(value: string): string {
  return value.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, PIN_LENGTH);
}

function formatPin(value: string): string {
  return value.length <= 4 ? value : `${value.slice(0, 4)}-${value.slice(4, PIN_LENGTH)}`;
}


export default function HomePage() {
  const router = useRouter();
  const { connect, connectionStatus, sessionId } = useAppStore(
    useShallow((s) => ({ connect: s.connect, connectionStatus: s.connectionStatus, sessionId: s.sessionId })),
  );
  const [pin, setPin] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);
  const searchQuery = useSyncExternalStore(
    (onStoreChange) => {
      window.addEventListener('popstate', onStoreChange);
      return () => window.removeEventListener('popstate', onStoreChange);
    },
    () => window.location.search,
    () => '',
  );
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const reason = new URLSearchParams(searchQuery).get('reason');
  const sessionNotice = noticeDismissed ? null
    : reason === 'revoked'
      ? {
          title: '当前连接已被主机端撤销',
          detail: '桌面端主动断开或撤销了此会话，为保护数据安全已结束本次访问。如需继续访问，请在桌面端重新生成连接码后输入。',
        }
      : reason === 'expired'
        ? {
            title: '登录状态已过期',
            detail: '为保护你的数据，长时间未续期的登录凭证已失效。请在下方输入桌面端新生成的 8 位连接码重新连接。',
          }
        : null;
  const [clientLabel, setClientLabel] = useState('我的设备');
  const [hostHistory, setHostHistory] = useState<HostHistoryEntry[]>([]);
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const pinInputRef = useRef<HTMLInputElement>(null);
  const hostButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      initTheme();
      try {
        const stored = localStorage.getItem('host-history');
        if (stored) setHostHistory((JSON.parse(stored) as HostHistoryEntry[]).slice(0, 8));
      } catch {}
      const savedLabel = localStorage.getItem('clientLabel');
      if (savedLabel) setClientLabel(savedLabel);
    }
    return () => {
      if (copyResetTimerRef.current !== null) clearTimeout(copyResetTimerRef.current);
    };
  }, []);

  // 已有 session → 直接跳转
  useEffect(() => {
    if (sessionId) router.push('/dashboard');
  }, [sessionId, router]);

  useEffect(() => {
    if (connectionStatus === 'connected') router.push('/dashboard');
  }, [connectionStatus, router]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (connectionStatus === 'connecting') return;
    if (pin.length !== PIN_LENGTH) {
      setPinError('请输入 8 位连接码');
      pinInputRef.current?.focus();
      return;
    }
    setPinError(null);
    setNoticeDismissed(true);
    if (typeof window !== 'undefined' && window.location.search) {
      window.history.replaceState(null, '', window.location.pathname);
    }
    try {
      if (typeof window !== 'undefined' && clientLabel.trim())
        localStorage.setItem('clientLabel', clientLabel.trim());
      await connect(pin, clientLabel);
    } catch (err) {
      // 内联错误与 aria-invalid / aria-describedby 绑定，焦点回到输入框方便直接改码
      setPinError(describeConnectError(err));
      pinInputRef.current?.focus();
      pinInputRef.current?.select?.();
    }
  };

  const handlePinChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setPin(normalizePin(e.target.value));
    if (pinError) setPinError(null);
  };

  const selectedHost = hostHistory.find((entry) => entry.hostId === selectedHostId) ?? null;

  const handleToggleHostHelp = (entry: HostHistoryEntry) => {
    setCopiedUrl(false);
    setSelectedHostId((prev) => (prev === entry.hostId ? null : entry.hostId));
  };

  const handleCloseHostHelp = (hostId: string) => {
    setCopiedUrl(false);
    setSelectedHostId(null);
    hostButtonRefs.current.get(hostId)?.focus();
  };

  const handleCopyWebUrl = async () => {
    if (typeof window === 'undefined') return;
    // 只复制站点入口，不包含任何连接码、令牌或历史会话信息
    const entryUrl = window.location.origin;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(entryUrl);
      setCopiedUrl(true);
      if (copyResetTimerRef.current !== null) clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = setTimeout(() => {
        copyResetTimerRef.current = null;
        setCopiedUrl(false);
      }, 2500);
    } catch {
      toast.error('复制失败', { description: '请手动复制浏览器地址栏中的网址' });
    }
  };

  const handleFocusPinInput = () => {
    const input = pinInputRef.current;
    if (!input) return;
    input.scrollIntoView?.({ block: 'center' });
    input.focus();
  };

  const formatDate = (ts: number) =>
    new Date(ts).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

  return (
    <div className="flex min-h-dvh bg-linear-to-br/srgb from-background to-[hsl(var(--secondary)/0.4)]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[60] focus:rounded-lg focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:shadow-lg"
      >
        跳到主要内容
      </a>

      {/* ===== 左侧：设备历史面板 ===== */}
      <aside
        aria-labelledby="recent-hosts-heading"
        className="hidden lg:flex w-72 xl:w-80 shrink-0 border-r border-border/50 bg-card/60 flex-col p-6"
      >
        {/* 品牌标识 */}
        <div className="mb-8">
          <p className="text-xl font-bold text-primary font-system">RemoteBridge</p>
          <p className="text-xs text-muted-foreground mt-1">远程文件桥接系统</p>
        </div>

        {/* 主机列表标题 */}
        <div className="flex items-center gap-2 mb-1">
          <History className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
          <h2 id="recent-hosts-heading" className="text-sm font-medium text-muted-foreground">最近使用的主机</h2>
        </div>
        <p className="text-xs text-muted-foreground mb-3">连接码一次性使用，点击主机查看重新连接步骤</p>

        {/* 最近使用的主机卡片 */}
        {hostHistory.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center text-center py-8">
            <Monitor className="w-10 h-10 text-muted-foreground/30 mb-3" aria-hidden="true" />
            <p className="text-sm text-muted-foreground">暂无主机记录</p>
            <p className="text-xs text-muted-foreground mt-1">首次连接后主机将显示在此处</p>
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto space-y-2">
            <div className="space-y-2" aria-labelledby="recent-hosts-heading">
              {hostHistory.map((entry) => {
                const isSelected = selectedHost?.hostId === entry.hostId;
                return (
                  <button
                    key={entry.hostId}
                    ref={(el) => {
                      if (el) hostButtonRefs.current.set(entry.hostId, el);
                    }}
                    type="button"
                    onClick={() => handleToggleHostHelp(entry)}
                    aria-expanded={isSelected}
                    aria-controls={isSelected ? 'recent-host-help' : undefined}
                    className={`w-full flex items-center gap-3 p-3 border rounded-xl transition-colors group text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring ${
                      isSelected
                        ? 'bg-secondary/80 border-primary/50'
                        : 'bg-background/60 hover:bg-secondary/80 border-border/50 hover:border-primary/40'
                    }`}
                  >
                    <div className="w-9 h-9 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
                      <Monitor className="w-4 h-4 text-primary" aria-hidden="true" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{entry.name}</p>
                      <p className="text-xs text-muted-foreground truncate">{entry.os || '未知系统'}</p>
                      <p className="text-xs text-muted-foreground mt-0.5 flex items-center gap-1">
                        <Clock className="w-2.5 h-2.5" aria-hidden="true" />
                        {formatDate(entry.lastConnected)}
                      </p>
                    </div>
                    <span className="sr-only">，查看重新连接步骤</span>
                    <ChevronRight
                      className={`w-4 h-4 text-muted-foreground group-hover:text-primary shrink-0 transition-transform ${isSelected ? 'rotate-90 text-primary' : ''}`}
                      aria-hidden="true"
                    />
                  </button>
                );
              })}
            </div>

            {selectedHost && (
              <div
                id="recent-host-help"
                role="region"
                aria-label={`重新连接「${selectedHost.name}」的步骤`}
                className="rounded-xl border border-border bg-background/80 p-3 text-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <p className="font-medium text-foreground">重新连接「{selectedHost.name}」</p>
                  <button
                    type="button"
                    onClick={() => handleCloseHostHelp(selectedHost.hostId)}
                    aria-label="收起重新连接步骤"
                    className="p-1.5 rounded text-muted-foreground hover:text-foreground hover:bg-secondary transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
                <p className="mt-1.5 text-muted-foreground">
                  连接码为一次性使用，浏览器不会保存旧连接码，需要重新授权：
                </p>
                <ol className="mt-2 list-decimal space-y-1 pl-4 text-muted-foreground">
                  <li>打开「{selectedHost.name}」上的 RemoteBridge 桌面端</li>
                  <li>在桌面端点击「生成连接码」，获取新的 8 位连接码</li>
                  <li>回到本页输入连接码并点击「连接」</li>
                </ol>
                <div className="mt-3 flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCopyWebUrl()}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-border bg-card text-foreground hover:bg-secondary transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {copiedUrl ? (
                      <Check className="w-3.5 h-3.5 text-primary" aria-hidden="true" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    {copiedUrl ? '已复制 Web 入口地址' : '复制 Web 入口地址'}
                  </button>
                  <button
                    type="button"
                    onClick={handleFocusPinInput}
                    className="w-full px-3 py-2 rounded-lg bg-primary text-primary-foreground font-medium hover:bg-primary/90 transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    去输入连接码
                  </button>
                </div>
                <p role="status" aria-live="polite" className="mt-2 text-muted-foreground">
                  {copiedUrl ? '已复制当前站点入口地址，不包含任何凭证' : ''}
                </p>
              </div>
            )}
          </div>
        )}

        {/* 底部安全说明 */}
        <div className="mt-6 pt-4 border-t border-border/40">
          <p className="text-xs text-muted-foreground flex items-center gap-1.5">
            <Shield className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            加密传输 · 无需开放端口
          </p>
        </div>
      </aside>

      {/* ===== 右侧：连接表单 ===== */}
      <main
        id="main-content"
        tabIndex={-1}
        className="flex-1 min-w-0 flex items-center justify-center px-4 py-6 sm:px-8 sm:py-8 lg:px-12 focus:outline-hidden"
      >
        <div className="w-full max-w-2xl">
          {/* 移动端品牌标识 — 侧边栏隐藏时显示 */}
          <div className="lg:hidden text-center mb-6">
            <p className="text-xl font-bold text-primary font-system">RemoteBridge</p>
            <p className="text-xs text-muted-foreground mt-0.5">远程文件桥接系统</p>
          </div>

          <motion.div
            className="text-center mb-8"
            initial={{ opacity: 0, y: -16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4 }}
          >
            {sessionNotice && (
              <div
                role="alert"
                className="mb-6 flex items-start gap-3 rounded-xl border border-destructive/30 bg-surface-danger/10 p-4 text-left"
              >
                <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-danger-text" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-foreground">{sessionNotice.title}</p>
                  <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{sessionNotice.detail}</p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setNoticeDismissed(true);
                    if (typeof window !== 'undefined') {
                      window.history.replaceState(null, '', window.location.pathname);
                    }
                  }}
                  aria-label="关闭提示"
                  className="inline-flex min-h-[32px] min-w-[32px] shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            )}
            <h1 className="text-2xl font-bold text-foreground">连接到远程电脑</h1>
            <p className="text-sm text-muted-foreground mt-2">在桌面端 RemoteBridge 生成连接码后输入</p>
          </motion.div>

          <motion.div
            className="bg-card rounded-2xl shadow-xl p-6 sm:p-10"
            initial={{ opacity: 0, y: 24, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ duration: 0.4, delay: 0.1 }}
          >
            <form onSubmit={handleSubmit} className="space-y-5">
              {/* PIN 输入框 */}
              <div>
                <label htmlFor="pin-input" className="block text-sm font-medium text-foreground mb-2">连接码</label>
                <input
                  id="pin-input"
                  ref={pinInputRef}
                  type="text"
                  inputMode="text"
                  value={formatPin(pin)}
                  onChange={handlePinChange}
                  placeholder="XXXX-XXXX"
                  className={`w-full px-4 py-3 bg-secondary border rounded-lg text-foreground text-center text-2xl font-mono tracking-widest focus:outline-hidden focus:ring-2 focus:ring-ring focus:border-transparent ${
                    pinError ? 'border-destructive' : 'border-border'
                  }`}
                  autoComplete="off"
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-invalid={pinError ? true : undefined}
                  aria-describedby={pinError ? 'pin-hint pin-error' : 'pin-hint'}
                />
                <p id="pin-hint" className="mt-1.5 text-xs text-muted-foreground">8 位字母+数字，在桌面应用中获取；连接码一次性使用，过期或被使用后需重新生成</p>
                {pinError && (
                  <p id="pin-error" role="alert" className="mt-1.5 text-sm text-danger-text">{pinError}</p>
                )}
              </div>

              {/* 设备标签 */}
              <div>
                <label htmlFor="client-label-input" className="block text-sm font-medium text-foreground mb-2">本设备名称</label>
                <input
                  id="client-label-input"
                  type="text"
                  value={clientLabel}
                  onChange={(e) => setClientLabel(e.target.value)}
                  placeholder="我的设备"
                  className="w-full px-4 py-3 bg-secondary border border-border rounded-lg text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring focus:border-transparent"
                />
              </div>

              {/* 连接按钮 */}
              <button
                type="submit"
                disabled={connectionStatus === 'connecting'}
                aria-busy={connectionStatus === 'connecting' || undefined}
                className="w-full py-3 bg-primary hover:bg-primary/90 disabled:opacity-40 disabled:cursor-not-allowed text-primary-foreground font-semibold rounded-lg transition-[background-color,transform] active:scale-[0.96] flex items-center justify-center focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              >
                {connectionStatus === 'connecting' ? (
                  <><Loader2 className="animate-spin -ml-1 mr-2 h-5 w-5" aria-hidden="true" />连接中…</>
                ) : '连接'}
              </button>
            </form>
            <p className="mt-4 text-center text-xs text-muted-foreground">
              <Link href="/privacy" className="underline underline-offset-2">
                隐私与 P2P 说明
              </Link>
            </p>
          </motion.div>
        </div>
      </main>
    </div>
  );
}
