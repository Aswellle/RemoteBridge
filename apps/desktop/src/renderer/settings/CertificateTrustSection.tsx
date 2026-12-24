/**
 * 自托管证书 —— 连接设置页内的信任配置区块
 *
 * 自托管 Relay 常用私有 CA（Caddy 本地 CA、内部 PKI）签发证书。桌面端默认只
 * 信任内置根证书，直接连会报 UNABLE_TO_GET_ISSUER_CERT_LOCALLY；过去只能靠
 * NODE_TLS_REJECT_UNAUTHORIZED=0 关掉全部校验。这里提供导入根证书的入口，
 * 校验照常执行。
 *
 * 交互：导入/移除都是立即生效的动作，不走"草稿 + 保存"流程。
 */
import { useCallback, useEffect, useState } from 'react';
import { ShieldCheck, ShieldAlert, Upload, Trash2, RefreshCw, Loader2 } from 'lucide-react';
import { Section, Button, ConfirmDialog, StatusDot } from '../components/ui';
import type { TrustInfo, RelayTlsVerifyResult } from '../../preload';

type VerifyState =
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'done'; result: RelayTlsVerifyResult };

export interface CertificateTrustSectionProps {
  /** 当前草稿中的 Relay API 地址，用于"验证连接" */
  relayApiUrl: string;
}

function formatDate(value: string): string {
  const ts = Date.parse(value);
  if (!Number.isFinite(ts)) return value;
  return new Date(ts).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

export function CertificateTrustSection({ relayApiUrl }: CertificateTrustSectionProps) {
  const [trust, setTrust] = useState<TrustInfo | null>(null);
  const [busy, setBusy] = useState<'idle' | 'import' | 'clear' | 'refresh'>('idle');
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const [verify, setVerify] = useState<VerifyState>({ state: 'idle' });
  const [confirmingRemove, setConfirmingRemove] = useState(false);

  const load = useCallback(async () => {
    try {
      setTrust(await window.electronAPI.getTrustInfo());
    } catch {
      // 主进程未就绪时保持上次状态，不弹错误
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 换了 Relay 地址，上一次的验证结果就不再适用
  useEffect(() => {
    setVerify({ state: 'idle' });
  }, [relayApiUrl]);

  const handleImport = useCallback(async () => {
    setBusy('import');
    setMessage(null);
    try {
      const res = await window.electronAPI.importTrustCert();
      if (res.canceled) return;
      if (!res.success) {
        setMessage({ tone: 'error', text: res.error || '导入失败' });
        return;
      }
      setTrust(res.trust ?? null);
      if (res.reconnect && !res.reconnect.reconnected) {
        setMessage({
          tone: 'error',
          text: `证书已导入，但重连 Relay 失败：${res.reconnect.error || '未知错误'}`,
        });
      } else {
        setMessage({ tone: 'success', text: '证书已导入，Relay 已按新证书重新连接' });
      }
      setVerify({ state: 'idle' });
    } catch (err) {
      setMessage({ tone: 'error', text: `导入失败：${(err as Error)?.message || '未知错误'}` });
    } finally {
      setBusy('idle');
    }
  }, []);

  const handleClear = useCallback(async () => {
    setBusy('clear');
    setMessage(null);
    try {
      const res = await window.electronAPI.clearTrustCert();
      if (!res.success) {
        setMessage({ tone: 'error', text: res.error || '移除失败' });
        return;
      }
      setTrust(res.trust ?? null);
      if (res.reconnect && !res.reconnect.reconnected) {
        setMessage({
          tone: 'error',
          text: `已移除证书，但重连 Relay 失败：${res.reconnect.error || '未知错误'}`,
        });
      } else {
        setMessage({ tone: 'success', text: '已移除导入的证书' });
      }
      setVerify({ state: 'idle' });
    } catch (err) {
      setMessage({ tone: 'error', text: `移除失败：${(err as Error)?.message || '未知错误'}` });
    } finally {
      setBusy('idle');
    }
  }, []);

  const handleRefresh = useCallback(async () => {
    setBusy('refresh');
    setMessage(null);
    try {
      const res = await window.electronAPI.refreshTrust();
      setTrust(res.trust ?? null);
      setMessage({ tone: 'success', text: '已重新读取信任库' });
    } catch {
      setMessage({ tone: 'error', text: '刷新失败' });
    } finally {
      setBusy('idle');
    }
  }, []);

  const handleVerify = useCallback(async () => {
    setVerify({ state: 'checking' });
    try {
      const result = await window.electronAPI.verifyRelayTls(relayApiUrl);
      setVerify({ state: 'done', result });
    } catch (err) {
      setVerify({
        state: 'done',
        result: { ok: false, error: (err as Error)?.message || '验证失败', target: relayApiUrl },
      });
    }
  }, [relayApiUrl]);

  const cert = trust?.extraCert ?? null;
  const imported = Boolean(trust?.extraCertPath);
  const problem = trust?.extraCertError || (cert && trust?.extraCertExpired ? '证书不在有效期内' : null);

  return (
    <>
    <Section
      title="自托管证书"
      description="连接使用私有 CA 签发的 Relay 时，先导入它的根证书。证书链与主机名仍会正常校验，只是多信任这一张根证书。"
    >
      <div className="space-y-3">
        {/* 信任来源概览 */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <StatusDot status={trust?.systemStoreMerged ? 'online' : 'offline'} />
            系统信任库
            {trust?.systemStoreMerged ? `（${trust.systemStoreCount} 张）` : '（未启用）'}
          </span>
          <span>生效根证书 {trust?.defaultCount ?? 0} 张</span>
          {trust?.fromEnvironment && <span>由环境变量指定</span>}
        </div>
        {trust?.systemStoreError && (
          <p className="text-xs text-warning">{trust.systemStoreError}</p>
        )}
        {trust && !trust.caApiAvailable && (
          <p className="text-xs text-warning">
            当前运行时无法读取系统信任库，请使用导入证书的方式。
          </p>
        )}

        {/* 已导入的证书 */}
        {imported ? (
          <div className="rounded-sm bg-surface-subtle px-3 py-2">
            {cert ? (
              <div className="space-y-0.5 text-xs">
                <div className="flex items-center gap-1.5 text-sm text-foreground">
                  <ShieldCheck className="size-3.5 text-success" aria-hidden="true" />
                  <span className="truncate">{cert.subject}</span>
                </div>
                <p className="text-muted-foreground">签发者：{cert.issuer}</p>
                <p className="text-muted-foreground">
                  有效期至 {formatDate(cert.validTo)} · SHA-256 {cert.fingerprint256.slice(0, 23)}…
                </p>
                {trust?.extraCertCount && trust.extraCertCount > 1 && (
                  <p className="text-muted-foreground">文件中包含 {trust.extraCertCount} 张证书</p>
                )}
              </div>
            ) : (
              <p className="font-mono text-xs break-all text-muted-foreground">{trust?.extraCertPath}</p>
            )}
          </div>
        ) : (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <ShieldAlert className="size-3.5 shrink-0" aria-hidden="true" />
            尚未导入自托管证书。若 Relay 使用公共 CA 签发的证书，无需导入。
          </p>
        )}

        {problem && <p role="alert" className="text-xs text-danger-text">{problem}</p>}

        {/* 操作 */}
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" onClick={handleImport} disabled={busy !== 'idle'}>
            {busy === 'import' ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Upload className="size-3.5" aria-hidden="true" />
            )}
            {imported ? '更换证书' : '导入根证书'}
          </Button>
          {imported && (
            <Button variant="ghost" size="sm" onClick={() => setConfirmingRemove(true)} disabled={busy !== 'idle' || trust?.fromEnvironment}>
              <Trash2 className="size-3.5" aria-hidden="true" />
              移除
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={handleRefresh} disabled={busy !== 'idle'}>
            <RefreshCw
              className={`size-3.5 ${busy === 'refresh' ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            重新读取信任库
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={handleVerify}
            disabled={verify.state === 'checking'}
          >
            {verify.state === 'checking' ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            ) : null}
            验证当前 Relay
          </Button>
        </div>

        {message && (
          <p
            role={message.tone === 'error' ? 'alert' : 'status'}
            className={`text-xs ${message.tone === 'success' ? 'text-success' : 'text-danger-text'}`}
          >
            {message.text}
          </p>
        )}

        {/* 验证结果 */}
        {verify.state === 'done' && (
          <div
            role={verify.result.ok ? 'status' : 'alert'}
            className="rounded-sm bg-surface-subtle px-3 py-2 text-xs"
          >
            {verify.result.ok ? (
              <p className="flex items-center gap-1.5 text-success">
                <ShieldCheck className="size-3.5" aria-hidden="true" />
                证书校验通过
                {verify.result.subject && <span className="text-muted-foreground">（{verify.result.subject}）</span>}
              </p>
            ) : (
              <p className="text-danger-text">{verify.result.error || '校验失败'}</p>
            )}
            <p className="mt-0.5 font-mono break-all text-muted-foreground">{verify.result.target}</p>
          </div>
        )}
      </div>
    </Section>

      {confirmingRemove && (
        <ConfirmDialog
          title="移除已导入的根证书？"
          description="移除后桌面端将立即按系统默认信任库重新连接 Relay。如果中继服务器使用的是这张私有 CA 签发的证书，重连会因证书不受信任而失败，在线远程会话会中断。"
          confirmLabel="移除并重新连接"
          tone="danger"
          busy={busy === 'clear'}
          onConfirm={() => {
            setConfirmingRemove(false);
            void handleClear();
          }}
          onCancel={() => setConfirmingRemove(false)}
        />
      )}
    </>
  );
}
