import { useState, type RefObject } from 'react';
import { AlertCircle, Check, ChevronDown, Copy, Eye, EyeOff, ShieldAlert, ShieldCheck, Unlink } from 'lucide-react';
import { describeHostRelayState, type HostRelayConnectionState } from '@remotebridge/shared';
import { Button, ConfirmDialog, DataList, DataRow, PageHeader, Skeleton, StatusDot } from '../components/ui';
import { formatCheckTime, getPlatformName } from '../format';

export interface HostSystemInfo {
  hostname: string;
  platform: string;
  arch: string;
  release?: string;
  osVersion?: string;
  appVersion?: string;
  electronVersion?: string;
  nodeVersion?: string;
}

export interface RelayServerInfo {
  reachable: boolean;
  version?: string;
  instanceId?: string;
  error?: string;
}

export type HostConnectionStatus = HostRelayConnectionState;
export type LocalRelayStatus = 'stopped' | 'starting' | 'running' | 'error';

export interface HostStatusPageProps {
  isLoading: boolean;
  connectionStatus: HostConnectionStatus;
  onlineClientCount: number;
  totalClients: number;
  systemInfo: HostSystemInfo | null;
  webVersion?: string;
  relay: {
    info: RelayServerInfo;
    checkedAt: number | null;
    latency: number;
    localRelayStatus: LocalRelayStatus;
    relayUrl?: string;
    lastPongAt?: number | null;
    onRefresh: () => void;
  };
  pin: {
    value: string;
    expired: boolean;
    error: string;
    copyError: string;
    copied: boolean;
    timeLeft: number | null;
    generating: boolean;
    displayRef: RefObject<HTMLDivElement | null>;
    onGenerate: () => void;
    onCopy: () => void;
  };
  onRegister: () => void;
  onDisconnect: () => void;
  onOpenSettings: () => void;
}

/** 从 ws(s):// URL 中提取 host:port 用于紧凑显示；非法 URL 回退原字符串截断 */
function formatRelayEndpoint(raw?: string): string {
  if (!raw) return '—';
  try {
    const url = new URL(raw);
    return url.host || raw;
  } catch {
    return raw.length > 40 ? `${raw.slice(0, 38)}…` : raw;
  }
}

function isSecureRelayUrl(raw?: string): boolean | null {
  if (!raw) return null;
  try {
    const protocol = new URL(raw).protocol;
    if (protocol === 'wss:') return true;
    if (protocol === 'ws:') return false;
    return null;
  } catch {
    return null;
  }
}

function describeLatencyQuality(latency: number): string {
  if (latency < 80) return '良好';
  if (latency < 200) return '一般';
  return '较高';
}

/**
 * 主机状态页。
 *
 * 只接收 AppShell 传入的状态与回调：连接状态、PIN、中继诊断等 IPC 订阅与轮询
 * 仍由 App 统一持有，本组件不注册任何事件监听器。
 */
export default function HostStatusPage({
  isLoading,
  connectionStatus,
  onlineClientCount,
  totalClients,
  systemInfo,
  webVersion,
  relay,
  pin,
  onRegister,
  onDisconnect,
  onOpenSettings,
}: HostStatusPageProps) {
  const { info: relayInfo, checkedAt: relayCheckedAt, latency, localRelayStatus: lrStatus } = relay;
  const [pinHidden, setPinHidden] = useState(false);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);

  const baseAvailability = describeHostRelayState(connectionStatus, {
    relayReachable: relayInfo.reachable,
  });
  const availability = (() => {
    switch (connectionStatus) {
      case 'connected':
        return { dot: 'bg-success', title: baseAvailability.title, detail: baseAvailability.detail };
      case 'connecting':
        return {
          dot: 'bg-warning animate-pulse',
          title: '正在连接 Relay…',
          detail: baseAvailability.detail,
        };
      case 'reconnecting':
        return {
          dot: 'bg-warning animate-pulse',
          title: '连接中断，正在自动重连…',
          detail: baseAvailability.detail,
        };
      case 'auth_recovering':
        return {
          dot: 'bg-warning animate-pulse',
          title: '正在重新验证主机身份…',
          detail: baseAvailability.detail,
        };
      case 'error':
        return {
          dot: 'bg-destructive',
          title: '无法连接到 Relay',
          detail: relayInfo.reachable === false
            ? 'Relay 服务器不可达。请确认服务器已启动，或在设置中检查服务器地址后重试。'
            : 'Relay 可达，但主机未完成注册。请重试连接，或在设置中检查连接配置。',
        };
      default:
        return {
          dot: 'bg-muted-foreground/40',
          title: '尚未连接到 Relay',
          detail: relayInfo.reachable === false
            ? '当前无法访问 Relay 服务器。请先启动服务器，或在设置中检查服务器地址。'
            : '点击「连接到 Relay 服务器」完成注册；连接成功后即可生成一次性连接码。',
        };
    }
  })();

  const secureWs = isSecureRelayUrl(relay.relayUrl);
  const canGenerateOrUsePin = connectionStatus === 'connected';

  return (
    <div className="p-8">
      <PageHeader
        title="连接状态"
        subtitle="确认主机是否可以远程访问，并生成一次性连接码"
      />

      {isLoading ? (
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
            className="bg-surface-raised rounded-xl p-6 mb-4 shadow-xs shadow-black/5 dark:shadow-none"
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
                  <h2
                    id="host-availability-heading"
                    className="text-xl font-semibold text-foreground"
                  >
                    {availability.title}
                  </h2>
                </div>
                <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted-foreground">
                  {availability.detail}
                </p>
                <p className="mt-3 text-sm text-foreground">
                  在线客户端{' '}
                  <span className="font-semibold tabular-nums">{onlineClientCount}</span> 个
                  <span className="text-muted-foreground">
                    （共 {totalClients} 个会话）
                  </span>
                </p>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {connectionStatus === 'idle' && (
                  <Button variant="primary" size="lg" onClick={onRegister}>
                    连接到 Relay 服务器
                  </Button>
                )}
                {connectionStatus === 'connecting' && (
                  <Button variant="primary" size="lg" disabled>
                    连接中…
                  </Button>
                )}
                {(connectionStatus === 'error' || connectionStatus === 'reconnecting') && (
                  <Button variant="primary" size="lg" onClick={onRegister}>
                    重试连接
                  </Button>
                )}
                {(connectionStatus === 'idle' || connectionStatus === 'error' || connectionStatus === 'reconnecting') && (
                  <Button variant="outline" size="lg" onClick={onOpenSettings}>
                    打开设置
                  </Button>
                )}
                {(connectionStatus === 'connected' || connectionStatus === 'connecting' || connectionStatus === 'reconnecting') && (
                  <Button variant="danger" size="lg" onClick={() => setConfirmingDisconnect(true)}>
                    <Unlink className="w-4 h-4" aria-hidden="true" />
                    断开连接
                  </Button>
                )}
              </div>
            </div>
          </section>

          {/* 连接健康概览条：中继地址、加密方式、RTT 质量与最后心跳始终可见（不藏进折叠区） */}
          <section
            aria-label="中继连接健康状态"
            className="mb-6 flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl bg-surface-subtle px-4 py-3 text-xs text-muted-foreground"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <span>中继地址</span>
              <span className="font-mono text-foreground" title={relay.relayUrl}>{formatRelayEndpoint(relay.relayUrl)}</span>
            </span>
            {secureWs !== null && (
              <span
                className={`inline-flex items-center gap-1 ${
                  secureWs ? 'text-muted-foreground' : 'font-medium text-warning'
                }`}
                title={
                  secureWs
                    ? '使用 WSS 加密连接中继服务器'
                    : secureWs === false
                      ? '使用未加密 ws:// 明文连接，仅建议在可信局域网或本机使用'
                      : undefined
                }
              >
                {secureWs ? (
                  <ShieldCheck className="size-3.5" aria-hidden="true" />
                ) : (
                  <ShieldAlert className="size-3.5" aria-hidden="true" />
                )}
                {secureWs ? 'WSS 加密' : 'WS 明文连接'}
              </span>
            )}
            <span className="tabular-nums">
              RTT{' '}
              <span className="text-foreground">
                {canGenerateOrUsePin ? (latency > 0 ? `${latency} ms（${describeLatencyQuality(latency)}）` : '测量中…') : '—'}
              </span>
            </span>
            <span className="tabular-nums">
              心跳{' '}
              <span className="text-foreground">
                {canGenerateOrUsePin && relay.lastPongAt
                  ? `${formatCheckTime(relay.lastPongAt)}`
                  : canGenerateOrUsePin
                    ? '连接建立中'
                    : '—'}
              </span>
            </span>
          </section>

          {/* 第二层：生成连接码（仅已连接可用） */}
          {connectionStatus === 'connected' && (
            <section
              aria-labelledby="pin-section-heading"
              className="bg-surface-raised rounded-xl p-6 mb-6 shadow-xs shadow-black/5 dark:shadow-none"
            >
              <h2 id="pin-section-heading" className="text-lg font-semibold text-foreground">
                生成连接码
              </h2>
              <p className="mt-1 mb-5 text-sm text-muted-foreground">
                生成一次性 PIN 码（5 分钟内有效），让远程设备通过浏览器连接到此电脑。
              </p>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="primary"
                  size="lg"
                  onClick={() => {
                    setPinHidden(false);
                    pin.onGenerate();
                  }}
                  disabled={pin.generating}
                >
                  {pin.generating
                    ? '生成中…'
                    : pin.value || pin.expired
                      ? '重新生成连接码'
                      : '生成连接码'}
                </Button>
                {pin.value && (
                  <Button
                    variant="outline"
                    size="lg"
                    onClick={() => setPinHidden((prev) => !prev)}
                    aria-pressed={pinHidden}
                  >
                    {pinHidden ? <Eye className="size-4" aria-hidden="true" /> : <EyeOff className="size-4" aria-hidden="true" />}
                    {pinHidden ? '显示连接码' : '隐藏连接码'}
                  </Button>
                )}
              </div>

              {pin.error && (
                <div role="alert" className="mt-3 flex items-center gap-2 text-sm text-danger-text">
                  <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>{pin.error}</span>
                </div>
              )}

              {pin.expired && !pin.value && (
                <div role="status" className="mt-3 flex items-center gap-2 text-sm text-warning">
                  <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>连接码已过期，已清除失效数字，请重新生成。</span>
                </div>
              )}

              {pin.value && (
                <div ref={pin.displayRef} className="mt-5 rounded-sm overflow-hidden border border-success/40 bg-success/5">
                  {/* 状态栏 */}
                  <div className="flex items-center justify-between px-4 py-2.5 bg-success/10 border-b border-success/20">
                    <div className="flex items-center gap-1.5 text-success text-xs font-semibold tracking-wide">
                      <span className="w-1.5 h-1.5 rounded-full bg-success inline-block animate-pulse" aria-hidden="true" />
                      一次性连接码已就绪
                    </div>
                    {pin.timeLeft !== null && (
                      <span
                        role="timer"
                        aria-label={`剩余 ${pin.timeLeft} 秒`}
                        className={`text-xs font-mono tabular-nums ${pin.timeLeft <= 60 ? 'text-danger-text font-semibold' : 'text-muted-foreground'}`}
                      >
                        {pin.timeLeft <= 60
                          ? `即将失效 ${pin.timeLeft}s`
                          : `${Math.floor(pin.timeLeft / 60)}:${String(pin.timeLeft % 60).padStart(2, '0')} 后失效`}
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
                        {pinHidden ? '••••' : pin.value.slice(0, 4)}
                      </span>
                      <span className="text-2xl text-muted-foreground/60 font-light select-none" aria-hidden="true">
                        —
                      </span>
                      <span className="text-3xl font-mono font-bold tracking-[0.15em] text-success bg-success/10 border border-success/30 rounded-lg px-4 py-2 select-all">
                        {pinHidden ? '••••' : pin.value.slice(4)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={pin.onCopy}
                        className={`inline-flex items-center gap-2 rounded-lg px-5 py-2 text-sm font-medium transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring ${
                          pin.copied
                            ? 'bg-success text-success-foreground'
                            : 'border border-success/40 bg-surface-raised text-success hover:border-success/60 hover:bg-surface-hover'
                        }`}
                      >
                        {pin.copied ? (
                          <Check className="w-4 h-4" aria-hidden="true" />
                        ) : (
                          <Copy className="w-4 h-4" aria-hidden="true" />
                        )}
                        {pin.copied ? '已复制！' : '复制连接码'}
                      </button>
                    </div>
                    {pin.copyError && (
                      <p role="alert" className="mt-2 text-xs text-danger-text">
                        {pin.copyError}
                      </p>
                    )}
                    <span role="status" aria-live="polite" className="sr-only">
                      {pin.copied ? '连接码已复制到剪贴板' : ''}
                    </span>
                    <p className="mt-2 text-xs text-muted-foreground">
                      此连接码仅可使用一次，过期后请重新生成。获得连接码的人即可远程访问共享目录，请勿公开分享。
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
                <h2 className="text-base font-semibold text-foreground">主机信息与诊断</h2>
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
                  <h3 className="text-xs font-semibold tracking-wider text-muted-foreground">
                    连接诊断
                  </h3>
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
                            : '测量中…'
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
                    onClick={() => void relay.onRefresh()}
                  >
                    重新检查
                  </Button>
                </section>

                <section>
                  <h3 className="text-xs font-semibold tracking-wider text-muted-foreground">
                    版本
                  </h3>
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
                  <h3 className="text-xs font-semibold tracking-wider text-muted-foreground">
                    本机
                  </h3>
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

      {confirmingDisconnect && (
        <ConfirmDialog
          title="断开与 Relay 的连接？"
          description={`断开后正在远程访问的 ${onlineClientCount} 个在线客户端将被断开，进行中的非断点续传任务会中断。Host 进程继续在后台运行，稍后可重新连接。`}
          confirmLabel="断开连接"
          tone="danger"
          onConfirm={() => {
            setConfirmingDisconnect(false);
            onDisconnect();
          }}
          onCancel={() => setConfirmingDisconnect(false)}
        />
      )}
    </div>
  );
}
