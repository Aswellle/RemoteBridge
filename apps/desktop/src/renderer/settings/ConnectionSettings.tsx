/**
 * Connection 设置页
 *
 * - 连接方式：本机 / RemoteBridge Connect / 自托管；
 * - 传输策略：自动（P2P 优先）/ 仅中继 / Legacy WS；
 * - P2P IP 暴露提示与隐私说明入口；
 * - 显式保存模式: 修改后显示 [Discard] [Save] footer。
 */
import { Section, Input, StatusDot } from '../components/ui';
import { Plug, ArrowRight, ShieldAlert, ShieldCheck, ExternalLink } from 'lucide-react';
import type { LocalRelayState } from './types';
import { CertificateTrustSection } from './CertificateTrustSection';
import { SaveModelHint } from './SaveModelHint';
import { validateRelayUrlForMode, validateRelayApiForMode } from './validation';

type ConnectionMode = 'local' | 'custom' | 'connect';
type TransferPolicy = 'auto' | 'relay-only' | 'legacy-ws';

export interface ConnectionSettingsProps {
  relayUrl: string;
  relayApiUrl: string;
  connectionMode: ConnectionMode;
  transferPolicy: TransferPolicy;
  cloudAvailable: boolean;
  cloudApiUrl?: string;
  onRelayUrlChange: (val: string) => void;
  onRelayApiUrlChange: (val: string) => void;
  onModeChange: (mode: ConnectionMode) => void;
  onPolicyChange: (policy: TransferPolicy) => void;
  onOpenPrivacy: () => void;
  lrStatus: LocalRelayState;
  lrPort: number;
  /** 当前构建是否包含本地 Relay 运行时（可选高级能力） */
  localRelayAvailable: boolean;
  configUrlPointsToLocal: boolean;
  saveStatus: 'idle' | 'success' | 'error';
  statusMessage: string;
  onFillLocal: () => void;
}

const STATUS_LABEL: Record<LocalRelayState, string> = {
  stopped: '未运行',
  starting: '启动中…',
  running: '运行中',
  error: '异常',
};

const MODES: Array<{ key: ConnectionMode; label: string; description: string }> = [
  { key: 'local', label: '本机', description: '使用本机 Relay（可选高级功能，需在「高级 → 本地 Relay」启用）' },
  { key: 'connect', label: 'RemoteBridge Connect', description: '零部署官方入口（需服务已启用）' },
  { key: 'custom', label: '自托管', description: '连接你自己的 Relay 服务' },
];

const POLICIES: Array<{ key: TransferPolicy; label: string }> = [
  { key: 'auto', label: '自动（P2P 优先）' },
  { key: 'relay-only', label: '仅中继（不暴露 P2P IP）' },
  { key: 'legacy-ws', label: 'Legacy WS' },
];

export function ConnectionSettings({
  relayUrl,
  relayApiUrl,
  connectionMode,
  transferPolicy,
  cloudAvailable,
  cloudApiUrl,
  onRelayUrlChange,
  onRelayApiUrlChange,
  onModeChange,
  onPolicyChange,
  onOpenPrivacy,
  lrStatus,
  lrPort,
  localRelayAvailable,
  configUrlPointsToLocal,
  saveStatus,
  statusMessage,
  onFillLocal,
}: ConnectionSettingsProps) {
  const editable = connectionMode === 'custom';
  // 只在非空或已保存出错时标红，避免刚切到「自托管」还没输入就先看到红色报错
  const relayValidation = validateRelayUrlForMode(relayUrl, connectionMode);
  const apiValidation = validateRelayApiForMode(relayApiUrl, connectionMode);
  const showRelayError = editable && !relayValidation.valid && Boolean(relayUrl.trim());
  const showApiError = editable && !apiValidation.valid && Boolean(relayApiUrl.trim());
  return (
    <div>
      <header className="mb-6">
        <h1 className="text-2xl font-semibold text-foreground">连接</h1>
        <p className="mt-1 text-sm text-muted-foreground">选择连接方式与文件传输路径</p>
        <SaveModelHint mode="explicit">修改后需点击底部「保存」才会生效</SaveModelHint>
        {saveStatus === 'success' && (
          <p role="status" className="mt-2 text-sm text-success">{statusMessage || '已保存'}</p>
        )}
      </header>

      <Section title="连接方式">
        <div className="grid gap-2 sm:grid-cols-3">
          {MODES.map((mode) => {
            const disabled = mode.key === 'connect' && !cloudAvailable;
            const active = connectionMode === mode.key;
            return (
              <button
                key={mode.key}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                onClick={() => onModeChange(mode.key)}
                title={disabled ? '此版本未启用 RemoteBridge Connect' : mode.description}
                className={`rounded-sm border px-3 py-2 text-left transition-colors ${
                  active
                    ? 'border-accent-border bg-accent-surface/10 text-foreground'
                    : disabled
                      ? 'cursor-not-allowed border-border bg-surface-subtle text-muted-foreground'
                      : 'border-border text-muted-foreground hover:bg-surface-hover hover:text-foreground'
                }`}
              >
                <div className="text-sm font-medium">{mode.label}</div>
                <div className="mt-0.5 text-xs">{disabled ? '未启用' : mode.description}</div>
              </button>
            );
          })}
        </div>
        {connectionMode === 'connect' && cloudApiUrl && (
          <p className="mt-2 font-mono text-xs text-muted-foreground">{cloudApiUrl}</p>
        )}
      </Section>

      <Section title="Relay 服务器">
        <div className="space-y-3">
          <div>
            <label htmlFor="relay-url" className="mb-1 block text-xs text-muted-foreground">服务器地址</label>
            <Input
              id="relay-url"
              value={relayUrl}
              onChange={(e) => onRelayUrlChange(e.target.value)}
              placeholder="wss://example.com/ws"
              className="font-mono"
              readOnly={!editable}
              aria-invalid={showRelayError ? true : undefined}
              aria-describedby={showRelayError ? 'relay-url-error' : undefined}
            />
            {showRelayError && (
              <p id="relay-url-error" role="alert" className="mt-1.5 text-xs text-danger-text">
                {relayValidation.error}
              </p>
            )}
          </div>
          <div>
            <label htmlFor="relay-api-url" className="mb-1 block text-xs text-muted-foreground">API 端点</label>
            <Input
              id="relay-api-url"
              value={relayApiUrl}
              onChange={(e) => onRelayApiUrlChange(e.target.value)}
              placeholder="https://example.com/api/v1"
              className="font-mono"
              readOnly={!editable}
              aria-invalid={showApiError ? true : undefined}
              aria-describedby={showApiError ? 'relay-api-url-error' : undefined}
            />
            {showApiError && (
              <p id="relay-api-url-error" role="alert" className="mt-1.5 text-xs text-danger-text">
                {apiValidation.error}
              </p>
            )}
          </div>
          {!editable && (
            <p className="text-xs text-muted-foreground">
              {connectionMode === 'connect'
                ? '地址由 RemoteBridge Connect 服务固定，切换回“自托管”后可编辑。'
                : '本机模式使用本地 Relay 地址；切换回“自托管”后可编辑。'}
            </p>
          )}
        </div>
      </Section>

      <Section title="文件传输策略">
        <div className="flex flex-wrap gap-2">
          {POLICIES.map((policy) => (
            <button
              key={policy.key}
              type="button"
              aria-pressed={transferPolicy === policy.key}
              onClick={() => onPolicyChange(policy.key)}
              className={`rounded-full px-3 py-1 text-xs transition-colors ${
                transferPolicy === policy.key
                  ? 'bg-accent-solid text-primary-foreground'
                  : 'bg-surface-subtle text-muted-foreground hover:text-foreground'
              }`}
            >
              {policy.label}
            </button>
          ))}
        </div>
        {transferPolicy === 'auto' ? (
          <div className="mt-3 flex items-start gap-2 rounded-sm bg-surface-warning/10 px-3 py-2 text-xs text-warning">
            <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>
              P2P 直连开启时对端可能看到本机或公网 IP。若不想暴露，选择“仅中继”（TURN/WSS）。
              <button
                type="button"
                onClick={onOpenPrivacy}
                className="ml-1 inline-flex items-center gap-0.5 rounded-xs font-medium text-accent-text underline underline-offset-2 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring"
              >
                隐私与 P2P 说明 <ExternalLink className="size-3" aria-hidden="true" />
              </button>
            </span>
          </div>
        ) : (
          <div className="mt-3 flex items-start gap-2 rounded-sm bg-surface-subtle px-3 py-2 text-xs text-muted-foreground">
            <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
            <span>
              当前不启用 P2P 直连，文件字节全部走中继通道，不会向对端暴露本机直连 IP。
              <button
                type="button"
                onClick={onOpenPrivacy}
                className="ml-1 inline-flex items-center gap-0.5 rounded-xs font-medium text-accent-text underline underline-offset-2 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring"
              >
                隐私与 P2P 说明 <ExternalLink className="size-3" aria-hidden="true" />
              </button>
            </span>
          </div>
        )}
      </Section>

      <Section title="本地 Relay 状态">
        {(localRelayAvailable || lrStatus !== 'stopped') && (
          <div className="flex items-center gap-2">
            <StatusDot status={lrStatus === 'running' ? 'online' : lrStatus === 'error' ? 'error' : 'offline'} />
            <span className="text-sm">{STATUS_LABEL[lrStatus]}</span>
            {lrStatus === 'running' && (
              <span className="font-mono text-xs text-muted-foreground">:{lrPort}</span>
            )}
          </div>
        )}
        {!localRelayAvailable && lrStatus === 'stopped' && (
          <p className="text-xs text-muted-foreground">
            本地 Relay 属于可选高级功能，当前构建未内置；如需在本机运行，请使用包含本地 Relay 的构建并在「高级 → 本地 Relay」启用。
          </p>
        )}
      </Section>

      {/* 自托管 Relay 的私有 CA：导入根证书后校验照常执行，无需关闭 TLS 校验 */}
      <CertificateTrustSection relayApiUrl={relayApiUrl} />

      {configUrlPointsToLocal && (
        <div className="mt-3 flex items-start gap-2 rounded-sm bg-surface-warning/10 px-3 py-2 text-xs text-warning">
          <Plug className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {localRelayAvailable
              ? `上方 Relay 地址指向本机 :${lrPort}，但本地 Relay 尚未启动。`
              : `上方 Relay 地址指向本机 :${lrPort}，当前构建未内置本地 Relay（可选高级功能）；请改为自托管 Relay 地址。`}
            {localRelayAvailable && (
              <button
                type="button"
                onClick={onFillLocal}
                className="ml-1 inline-flex items-center gap-0.5 rounded-xs font-medium text-accent-text underline underline-offset-2 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring"
              >
                填充本地地址 <ArrowRight className="size-3" aria-hidden="true" />
              </button>
            )}
          </span>
        </div>
      )}

    </div>
  );
}
