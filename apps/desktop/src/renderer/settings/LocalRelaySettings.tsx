/**
 * Local Relay 设置页
 *
 * 设计规范 (Spec §27, §28):
 * - Status block: ● Running + port + [Stop/Start]
 * - Configuration: Port + Start with app (Switch)
 * - Diagnostics: 默认折叠，点击展开日志
 * - 日志不再永久展示 44px 高
 */
import { useState } from 'react';
import { Section, SettingRow, Switch, StatusDot, Button, Divider } from '../components/ui';
import { Play, Square, AlertCircle, Loader2, ChevronDown, ChevronUp } from 'lucide-react';
import type { LocalRelayState } from './types';
import { validateRelayPort } from './validation';
export interface LocalRelaySettingsProps {
  status: LocalRelayState;
  /** 当前构建是否包含本地 Relay 运行时（默认安装包不内置） */
  available: boolean;
  port: number;
  autoStart: boolean;
  error: string;
  logs: string[];
  logRef: React.Ref<HTMLDivElement>;
  loading: boolean;
  onPortChange: (val: number) => void;
  onPortSave: () => void;
  onAutoStart: (val: boolean) => void;
  onStart: () => void;
  onStop: () => void;
}

const STATUS_LABEL: Record<LocalRelayState, string> = {
  stopped: '未运行',
  starting: '启动中…',
  running: '已运行',
  error: '错误',
};

export function LocalRelaySettings({
  status,
  available,
  port,
  autoStart,
  error,
  logs,
  logRef,
  loading,
  onPortChange,
  onPortSave,
  onAutoStart,
  onStart,
  onStop,
}: LocalRelaySettingsProps) {
  const [logsExpanded, setLogsExpanded] = useState(false);
  const [diagCopied, setDiagCopied] = useState<'idle' | 'ok' | 'fail'>('idle');
  // 端口输入先保留字符串草稿：清空或输入非法值时不立即把 0 / NaN 写入父状态
  const [portDraft, setPortDraft] = useState<string | null>(null);
  const [portNotice, setPortNotice] = useState('');
  const shownPort = portDraft ?? String(port);
  const parsedPort = Number(shownPort);
  const portCheck = shownPort.trim() === ''
    ? { valid: false, error: '端口不能为空' }
    : validateRelayPort(parsedPort);

  const dotStatus = status === 'running' ? 'online' : status === 'error' ? 'error' : status === 'starting' ? 'connecting' : 'offline';

  return (
    <div>
      <header className="mb-6">
        <h1 className="text-2xl font-semibold text-foreground">本地 Relay</h1>
        <p className="mt-1 text-sm text-muted-foreground">可选高级功能：在此机器上直接运行 Relay，无需另开终端</p>
      </header>

      {!available && (
        <div className="mb-4 flex items-start gap-2 rounded-sm bg-surface-warning/10 px-3 py-2 text-xs text-warning">
          <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span>
            当前构建未内置本地 Relay 运行时（默认安装包不包含）。请使用自托管 Relay 地址；如需本地 Relay，请使用包含本地 Relay 的构建（package:*:local-relay），开发模式下需先构建 apps/server。
          </span>
        </div>
      )}

      {/* 状态块 */}
      <div className="mb-4 rounded-sm bg-surface-raised p-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <StatusDot status={dotStatus} />
            <span className="text-sm font-medium">{STATUS_LABEL[status]}</span>
            {status === 'running' && (
              <span className="font-mono text-xs text-muted-foreground">:{port}</span>
            )}
          </div>
          {(status === 'stopped' || status === 'error') ? (
            <Button variant="primary" onClick={onStart} disabled={loading || !available}>
              {loading ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Play className="size-3.5" aria-hidden="true" />
              )}
              启动
            </Button>
          ) : (
            <Button variant="secondary" onClick={onStop} disabled={loading || status === 'starting'}>
              {loading ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Square className="size-3.5" aria-hidden="true" />
              )}
              停止
            </Button>
          )}
        </div>

        {status === 'error' && error && (
          <div
            role="alert"
            className="mt-3 flex items-start gap-2 rounded-sm bg-surface-danger/10 px-3 py-2 text-sm text-danger-text"
          >
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}
      </div>

      {/* 配置 */}
      <Section title="配置">
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <label htmlFor="local-relay-port" className="w-12 shrink-0 text-xs text-muted-foreground">端口</label>
            <input
              id="local-relay-port"
              type="number"
              inputMode="numeric"
              min={1024}
              max={65535}
              value={shownPort}
              disabled={!available}
              aria-invalid={portNotice ? true : undefined}
              aria-describedby={portNotice ? 'local-relay-port-error' : undefined}
              onChange={(e) => {
                const raw = e.target.value;
                setPortDraft(raw);
                setPortNotice('');
                if (validateRelayPort(Number(raw)).valid) onPortChange(Number(raw));
              }}
              onBlur={() => {
                if (portCheck.valid) {
                  setPortDraft(null);
                  onPortChange(parsedPort);
                  onPortSave();
                } else {
                  // 非法值不提交，回退到已生效端口并保留可读提示
                  setPortDraft(null);
                  setPortNotice(portCheck.error || '端口无效');
                }
              }}
              className="h-9 w-24 rounded-sm border border-transparent bg-surface-subtle px-3 font-mono text-sm focus:border-accent-border/30 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring disabled:cursor-not-allowed disabled:text-muted-foreground"
            />
            <span className="text-xs text-muted-foreground">
              有效范围 1024–65535；失焦自动保存，若本地 Relay 正在运行会自动重启生效
            </span>
            {portNotice && (
              <p id="local-relay-port-error" role="alert" className="w-full text-xs text-danger-text">
                {portNotice}，已保留原端口 {port}。
              </p>
            )}
          </div>
          <Divider />
          <SettingRow
            title="随应用启动"
            description="打开应用时自动启动本地 Relay（修改后立即生效）"
            disabled={!available}
            control={<Switch checked={autoStart} onChange={onAutoStart} ariaLabel="随应用启动" />}
          />
        </div>
      </Section>

      {/* 诊断日志 —— 折叠 */}
      <Section title="诊断">
        <div className="flex items-center justify-between gap-2 pb-2">
          <span className="text-xs text-muted-foreground">复制不含密钥/路径的脱敏诊断摘要，便于反馈问题</span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-live="polite"
            onClick={() => {
              void window.electronAPI.copyDiagnostics?.()
                .then((res) => setDiagCopied(res?.success ? 'ok' : 'fail'))
                .catch(() => setDiagCopied('fail'));
            }}
          >
            {diagCopied === 'ok' ? '已复制' : diagCopied === 'fail' ? '复制失败' : '复制诊断信息'}
          </Button>
        </div>
        <button
          type="button"
          onClick={() => setLogsExpanded((v) => !v)}
          className="flex w-full items-center justify-between rounded-sm px-1 py-2 text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring"
          aria-expanded={logsExpanded}
          aria-controls={logsExpanded ? 'local-relay-logs' : undefined}
        >
          <span>运行日志（最近 {logs.length} 行）</span>
          {logsExpanded ? (
            <ChevronUp className="size-4" aria-hidden="true" />
          ) : (
            <ChevronDown className="size-4" aria-hidden="true" />
          )}
        </button>
        {logsExpanded && (
          <div
            id="local-relay-logs"
            ref={logRef}
            className="mt-2 h-44 overflow-y-auto rounded-sm bg-surface-subtle p-2 font-mono text-xs text-muted-foreground"
          >
            {logs.length === 0 ? (
              <span className="text-muted-foreground">暂无日志</span>
            ) : (
              logs.map((line, i) => <div key={i}>{line}</div>)
            )}
          </div>
        )}
      </Section>
    </div>
  );
}
