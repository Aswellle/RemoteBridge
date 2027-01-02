/**
 * Settings 主框架 —— 状态编排 + 脏变更追踪 + 未保存提示
 *
 * 设计规范 (Spec §21, §31):
 * - 左侧导航 + 主内容区
 * - 主区域宽度 min(760px, available)
 * - 两类保存模式：
 *   Immediate: theme / minimizeToTray / autoStart —— 修改即生效
 *   Explicit:  relayUrl / relayApiUrl / uploadPaths / port —— 需点保存
 * - Explicit 变更后显示 sticky footer: [Discard] [Save]
 */
import { useState, useEffect, useCallback, useRef } from 'react';
import { applyTheme } from '../theme';
import { Button, Skeleton, showToast } from '../components/ui';
import { SettingsSidebar } from './SettingsSidebar';
import type {
  SettingsData,
  UploadPaths,
  SysInfo,
  LocalRelayState,
} from './types';
import { GeneralSettings } from './GeneralSettings';
import { AppearanceSettings } from './AppearanceSettings';
import { ConnectionSettings } from './ConnectionSettings';
import { LocalRelaySettings } from './LocalRelaySettings';
import { FileHandlingSettings } from './FileHandlingSettings';
import { AboutSettings } from './AboutSettings';
import type { SettingsSectionId } from './types';
import type { ProtectedPathPlatform } from '@remotebridge/shared';
import type { InstantFeedbackState } from './SaveModelHint';
import {
  validateRelayPort,
  validateRelayUrlForMode,
  validateRelayApiForMode,
  validateAbsoluteDirectoryPath,
} from './validation';

type ImmediateKey = 'theme' | 'autoStart' | 'minimizeToTray';
type ImmediateFeedback = InstantFeedbackState & { key: ImmediateKey };
const IMMEDIATE_LABELS: Record<ImmediateKey, string> = {
  theme: '主题',
  autoStart: '开机自启',
  minimizeToTray: '最小化到托盘',
};

const INITIAL_SETTINGS: SettingsData = {
  relayUrl: 'ws://127.0.0.1:3002/ws',
  relayApiUrl: 'http://127.0.0.1:3002/api/v1',
  autoStart: false,
  minimizeToTray: true,
  theme: 'dark',
  connectionMode: 'local',
  transferPolicy: 'legacy-ws',
  cloudAvailable: false,
};

export default function SettingsShell() {
  const [activeSection, setActiveSection] = useState<SettingsSectionId>('general');
  const [isLoading, setIsLoading] = useState(true);

  // === 立即生效的设置 ===
  const [settings, setSettings] = useState<SettingsData>(INITIAL_SETTINGS);

  // === 显式保存的设置 (dirty tracking) ===
  const [draftRelayUrl, setDraftRelayUrl] = useState(settings.relayUrl);
  const [draftRelayApiUrl, setDraftRelayApiUrl] = useState(settings.relayApiUrl);
  const [draftMode, setDraftMode] = useState<SettingsData['connectionMode']>(settings.connectionMode);
  const [draftPolicy, setDraftPolicy] = useState<SettingsData['transferPolicy']>(settings.transferPolicy);
  const [isSaving, setIsSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'success' | 'error'>('idle');
  const [statusMessage, setStatusMessage] = useState('');

  // === 立即生效设置的保存反馈 ===
  const [instantFeedback, setInstantFeedback] = useState<ImmediateFeedback | null>(null);
  const instantTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 始终指向最新的已保存设置，避免连续切换即时设置时用旧快照覆盖另一项
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  // === 上传路径 ===
  const [uploadPaths, setUploadPaths] = useState<UploadPaths>({
    images: '', videos: '', documents: '', archives: '', markdown: '',
  });
  // 平台默认路径：用于在界面上标记"默认"状态并提供一键恢复默认
  const [uploadPathDefaults, setUploadPathDefaults] = useState<UploadPaths | null>(null);
  const [savedUploadPaths, setSavedUploadPaths] = useState<UploadPaths | null>(null);
  const [isSavingPaths, setIsSavingPaths] = useState(false);
  const [pathsSaveStatus, setPathsSaveStatus] = useState<'idle' | 'success' | 'error'>('idle');
  const [pathsSaveError, setPathsSaveError] = useState('');

  // === 系统信息 ===
  const [sysInfo, setSysInfo] = useState<SysInfo | null>(null);

  // === 本地 Relay（可选高级能力） ===
  const [lrStatus, setLrStatus] = useState<LocalRelayState>('stopped');
  const [lrAvailable, setLrAvailable] = useState(false);
  const [lrPort, setLrPort] = useState(3002);
  const [lrAutoStart, setLrAutoStart] = useState(false);
  const [lrError, setLrError] = useState('');
  const [lrLogs, setLrLogs] = useState<string[]>([]);
  const [lrLoading, setLrLoading] = useState(false);
  const logContainerRef = useRef<HTMLDivElement>(null);

  // ── 加载设置 ──
  useEffect(() => {
    async function load() {
      try {
        const data = await window.electronAPI.getSettings();
        setSettings(data);
        setDraftRelayUrl(data.relayUrl);
        setDraftRelayApiUrl(data.relayApiUrl);
        setDraftMode(data.connectionMode);
        setDraftPolicy(data.transferPolicy);
      } catch (err) {
        console.error('加载设置失败:', err);
      } finally {
        setIsLoading(false);
      }
    }
    load();
  }, []);

  // ── 加载上传路径（含平台默认值，用于回显真实落盘路径） ──
  useEffect(() => {
    async function load() {
      try {
        const result = await window.electronAPI.getUploadPaths();
        if (result.success && result.data) {
          setUploadPaths(result.data.paths);
          setSavedUploadPaths(result.data.paths);
          setUploadPathDefaults(result.data.defaults);
        }
      } catch {}
    }
    load();
  }, []);

  // ── 系统信息 ──
  useEffect(() => {
    window.electronAPI.getSystemInfo().then(setSysInfo).catch(() => {});
  }, []);

  // ── 本地 Relay 初始状态 ──
  useEffect(() => {
    Promise.all([
      window.electronAPI.localRelayGetState(),
      window.electronAPI.localRelayGetConfig?.() ?? Promise.resolve({ port: 3002, autoStart: false }),
    ]).then(([state, cfg]) => {
      setLrStatus(state.status as LocalRelayState);
      setLrAvailable(!!state.available);
      setLrError(state.error || '');
      setLrLogs(state.logs);
      setLrPort(cfg.port);
      setLrAutoStart(cfg.autoStart);
    }).catch(() => {});
  }, []);

  // ── 本地 Relay 事件订阅 ──
  useEffect(() => {
    const unsubStatus = window.electronAPI.onLocalRelayStatus?.(({ status, error }) => {
      setLrStatus(status as LocalRelayState);
      setLrError(error || '');
      setLrLoading(false);
    });
    const unsubLog = window.electronAPI.onLocalRelayLog?.((line) => {
      setLrLogs((prev) => {
        const next = [...prev, line];
        return next.length > 200 ? next.slice(next.length - 200) : next;
      });
    });
    return () => {
      if (typeof unsubStatus === 'function') unsubStatus();
      if (typeof unsubLog === 'function') unsubLog();
    };
  }, []);

  // ── 日志自动滚动 ──
  useEffect(() => {
    if (logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
    }
  }, [lrLogs]);

  // ── 脏判断: relay 地址是否被修改 ──
  const hasConnectionDraft =
    draftRelayUrl !== settings.relayUrl ||
    draftRelayApiUrl !== settings.relayApiUrl ||
    draftMode !== settings.connectionMode ||
    draftPolicy !== settings.transferPolicy;

  const scheduleInstantClear = useCallback((key: ImmediateKey) => {
    if (instantTimerRef.current) clearTimeout(instantTimerRef.current);
    instantTimerRef.current = setTimeout(() => {
      instantTimerRef.current = null;
      setInstantFeedback((prev) => (prev && prev.key === key && prev.state === 'success' ? null : prev));
    }, 3000);
  }, []);

  useEffect(() => () => {
    if (instantTimerRef.current) clearTimeout(instantTimerRef.current);
  }, []);

  // ── 立即生效的设置：先乐观更新，持久化失败则回滚并提示原因 ──
  const applyImmediateChange = useCallback(
    async (
      key: ImmediateKey,
      value: boolean | 'light' | 'dark',
      previousValue: boolean | 'light' | 'dark',
    ) => {
      const next = { ...settingsRef.current, [key]: value } as SettingsData;
      settingsRef.current = next;
      setSettings(next);
      if (key === 'theme') applyTheme(value as 'light' | 'dark');
      if (instantTimerRef.current) {
        clearTimeout(instantTimerRef.current);
        instantTimerRef.current = null;
      }
      setInstantFeedback({ key, state: 'saving' });
      const label = IMMEDIATE_LABELS[key];
      try {
        const result = await window.electronAPI.saveSettings(next);
        if (result && result.success === false) {
          throw new Error(result.error || '保存失败');
        }
        setInstantFeedback({ key, state: 'success', message: `${label}已保存并立即生效` });
        scheduleInstantClear(key);
      } catch (err: any) {
        // 回滚到变更前的值，保证界面与实际持久化配置一致
        const latest = settingsRef.current;
        const reverted = { ...latest, [key]: previousValue } as SettingsData;
        settingsRef.current = reverted;
        setSettings(reverted);
        if (key === 'theme') applyTheme(previousValue as 'light' | 'dark');
        const reason = err?.message || '请稍后重试';
        setInstantFeedback({
          key,
          state: 'error',
          message: `${label}保存失败，已恢复原设置：${reason}`,
          retry: () => {
            void applyImmediateChange(key, value, previousValue);
          },
        });
      }
    },
    [scheduleInstantClear],
  );

  // ── 立即生效: 主题 ──
  const handleThemeChange = useCallback((theme: 'light' | 'dark') => {
    if (settingsRef.current.theme === theme) return;
    void applyImmediateChange('theme', theme, settingsRef.current.theme);
  }, [applyImmediateChange]);

  // ── 立即生效: 开关 ──
  const handleImmediateToggle = useCallback(
    (key: 'autoStart' | 'minimizeToTray', val: boolean) => {
      if (settingsRef.current[key] === val) return;
      void applyImmediateChange(key, val, settingsRef.current[key]);
    },
    [applyImmediateChange],
  );

  // ── 显式保存: 连接地址 ──
  const handleSaveConnection = useCallback(async () => {
    if (!hasConnectionDraft) return;
    setIsSaving(true);
    setSaveStatus('idle');
    setStatusMessage('');
    try {
      const result = await window.electronAPI.saveSettings({
        ...settingsRef.current,
        relayUrl: draftRelayUrl,
        relayApiUrl: draftRelayApiUrl,
        connectionMode: draftMode,
        transferPolicy: draftPolicy,
      });
      if (result.success) {
        const saved: SettingsData = {
          ...settingsRef.current,
          relayUrl: draftRelayUrl,
          relayApiUrl: draftRelayApiUrl,
          connectionMode: draftMode,
          transferPolicy: draftPolicy,
        };
        settingsRef.current = saved;
        setSettings(saved);
        setSaveStatus('success');
        let message = '已保存';
        if (result.reconnected) {
          message = '已保存并重新连接 Relay';
        } else if (result.reconnectError) {
          message = `已保存，但重新连接 Relay 失败：${result.reconnectError}`;
        }
        setStatusMessage(message);
        // footer 在保存成功后因草稿清空而隐藏，用 toast 保证成功结果始终可见
        showToast(result.reconnectError && !result.reconnected ? 'warning' : 'success', message);
        setTimeout(() => setSaveStatus('idle'), 3000);
      } else {
        // 保存失败时保留草稿与 footer，方便直接修改或重试
        setSaveStatus('error');
        setStatusMessage(result.error || '请稍后重试');
      }
    } catch (err: any) {
      setSaveStatus('error');
      setStatusMessage(err?.message || '请稍后重试');
    } finally {
      setIsSaving(false);
    }
  }, [draftRelayUrl, draftRelayApiUrl, draftMode, draftPolicy, hasConnectionDraft]);

  const handleDiscardConnection = useCallback(() => {
    setDraftRelayUrl(settings.relayUrl);
    setDraftRelayApiUrl(settings.relayApiUrl);
    setDraftMode(settings.connectionMode);
    setDraftPolicy(settings.transferPolicy);
    setSaveStatus('idle');
    setStatusMessage('');
  }, [settings]);

  const handleModeChange = useCallback((mode: SettingsData['connectionMode']) => {
    setDraftMode(mode);
    if (mode === 'connect' && settings.cloudApiUrl && settings.cloudWsUrl) {
      setDraftRelayUrl(settings.cloudWsUrl);
      setDraftRelayApiUrl(settings.cloudApiUrl);
    } else if (mode === 'local') {
      setDraftRelayUrl(`ws://127.0.0.1:${lrPort}/ws`);
      setDraftRelayApiUrl(`http://127.0.0.1:${lrPort}/api/v1`);
    }
  }, [settings.cloudApiUrl, settings.cloudWsUrl, lrPort]);

  // ── 上传路径 ──
  const handleSelectPath = useCallback(async (category: keyof UploadPaths) => {
    const dir = await window.electronAPI.selectDirectory();
    if (dir) setUploadPaths((prev) => ({ ...prev, [category]: dir }));
  }, []);

  // ── 在文件管理器中打开该类别的保存目录 ──
  const handleOpenUploadPath = useCallback(
    async (category: keyof UploadPaths) => {
      // 输入框为空时回落到平台默认路径，保证按钮始终指向真实目录
      const target = uploadPaths[category] || uploadPathDefaults?.[category];
      if (!target) return;
      await window.electronAPI.openPath(target);
    },
    [uploadPaths, uploadPathDefaults],
  );

  // ── 单个类别恢复为平台默认路径 ──
  const handleResetUploadPath = useCallback(
    (category: keyof UploadPaths) => {
      if (!uploadPathDefaults) return;
      setUploadPaths((prev) => ({ ...prev, [category]: uploadPathDefaults[category] }));
    },
    [uploadPathDefaults],
  );

  const handleSaveUploadPaths = useCallback(async () => {
    setIsSavingPaths(true);
    setPathsSaveStatus('idle');
    setPathsSaveError('');
    try {
      // 空输入回落到平台默认路径，避免把空字符串写进配置导致后续落盘失败
      const normalized = { ...uploadPaths };
      if (uploadPathDefaults) {
        (Object.keys(normalized) as (keyof UploadPaths)[]).forEach((cat) => {
          if (!normalized[cat]?.trim()) normalized[cat] = uploadPathDefaults[cat];
        });
      }
      const invalidCategory = (Object.keys(normalized) as (keyof UploadPaths)[]).find(
        (cat) => !validateAbsoluteDirectoryPath(normalized[cat], true, sysInfo?.platform as ProtectedPathPlatform | undefined).valid,
      );
      if (invalidCategory) {
        setPathsSaveStatus('error');
        setPathsSaveError('请填写合法的绝对目录路径（不能位于系统目录）');
        setIsSavingPaths(false);
        return;
      }
      const result = await window.electronAPI.setUploadPaths(normalized);
      if (result.success) {
        setUploadPaths(normalized);
        setSavedUploadPaths(normalized);
        setPathsSaveStatus('success');
        setTimeout(() => setPathsSaveStatus('idle'), 3000);
      } else {
        // 保存失败时保留草稿，显示主进程返回的原因
        setPathsSaveStatus('error');
        setPathsSaveError(result.error || '请稍后重试');
      }
    } catch (err: any) {
      setPathsSaveStatus('error');
      setPathsSaveError(err?.message || '请稍后重试');
    } finally {
      setIsSavingPaths(false);
    }
  }, [uploadPaths, uploadPathDefaults]);

  // ── 本地 Relay 操作 ──
  const handleLrStart = useCallback(async () => {
    setLrLoading(true);
    setLrError('');
    try {
      const res = await window.electronAPI.localRelayStart(lrPort);
      if (!res.success) { setLrError(res.error || '本地 Relay 启动失败'); setLrLoading(false); }
    } catch (err: any) {
      setLrError(err?.message || '本地 Relay 启动失败');
      setLrLoading(false);
    }
  }, [lrPort]);

  const handleLrStop = useCallback(async () => {
    setLrLoading(true);
    setLrError('');
    try {
      await window.electronAPI.localRelayStop();
    } catch (err: any) {
      setLrError(err?.message || '停止本地 Relay 失败');
    } finally {
      setLrLoading(false);
    }
  }, []);

  const handleLrAutoStart = useCallback(async (val: boolean) => {
    setLrAutoStart(val);
    try {
      await window.electronAPI.localRelaySetConfig({ autoStart: val });
    } catch (err: any) {
      setLrAutoStart(!val);
      setLrError(err?.message || '保存自启动设置失败');
    }
  }, []);

  const handleLrPortSave = useCallback(async () => {
    if (!validateRelayPort(lrPort).valid) return;
    try {
      await window.electronAPI.localRelaySetConfig({ port: lrPort });
    } catch (err: any) {
      setLrError(err?.message || '保存端口失败');
    }
  }, [lrPort]);

  const handleFillLocalRelayUrls = useCallback(() => {
    const url = `ws://127.0.0.1:${lrPort}/ws`;
    const api = `http://127.0.0.1:${lrPort}/api/v1`;
    setDraftRelayUrl(url);
    setDraftRelayApiUrl(api);
  }, [lrPort]);

  // ── 检测地址是否指向本地但未启动 ──
  const configUrlPointsToLocal =
    lrStatus === 'stopped' &&
    (draftRelayUrl.includes(`127.0.0.1:${lrPort}`) ||
      draftRelayUrl.includes(`localhost:${lrPort}`));

  const hasUploadPathsDraft =
    !savedUploadPaths ||
    (Object.keys(uploadPaths) as (keyof UploadPaths)[]).some(
      (cat) => (uploadPaths[cat] ?? '') !== (savedUploadPaths[cat] ?? ''),
    );

  if (isLoading) {
    return (
      <div className="flex h-full">
        <aside className="w-56 shrink-0 p-4">
          <div className="space-y-2">
            {[...Array(6)].map((_, i) => (
              <Skeleton key={i} className="h-10 w-full bg-surface-subtle" />
            ))}
          </div>
        </aside>
        <div className="flex-1 p-6">
          <Skeleton className="mb-4 h-7 w-40 bg-surface-subtle" />
          <div className="space-y-3">
            {[...Array(4)].map((_, i) => (
              <Skeleton key={i} className="h-14 w-full bg-surface-subtle" />
            ))}
          </div>
        </div>
      </div>
    );
  }

  const connectionUrlError = draftMode !== 'connect'
    ? validateRelayUrlForMode(draftRelayUrl, draftMode).error ?? validateRelayApiForMode(draftRelayApiUrl, draftMode).error ?? null
    : null;
  const connectionFooterVisible = activeSection === 'connection' && hasConnectionDraft;

  return (
    <div className="flex h-full min-h-0">
      <SettingsSidebar active={activeSection} onChange={setActiveSection} />

      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full min-w-0 max-w-[760px] px-6 py-6">
          {activeSection === 'general' && (
            <GeneralSettings
              autoStart={settings.autoStart}
              minimizeToTray={settings.minimizeToTray}
              onAutoStartChange={(v) => handleImmediateToggle('autoStart', v)}
              onMinimizeChange={(v) => handleImmediateToggle('minimizeToTray', v)}
              platform={sysInfo?.platform}
              feedback={instantFeedback && instantFeedback.key !== 'theme' ? instantFeedback : null}
            />
          )}

          {activeSection === 'appearance' && (
            <AppearanceSettings
              theme={settings.theme}
              onThemeChange={handleThemeChange}
              feedback={instantFeedback && instantFeedback.key === 'theme' ? instantFeedback : null}
            />
          )}

          {activeSection === 'connection' && (
            <ConnectionSettings
              relayUrl={draftRelayUrl}
              relayApiUrl={draftRelayApiUrl}
              connectionMode={draftMode}
              transferPolicy={draftPolicy}
              cloudAvailable={settings.cloudAvailable}
              cloudApiUrl={settings.cloudApiUrl}
              onRelayUrlChange={(v) => { setDraftRelayUrl(v); if (saveStatus !== 'idle') { setSaveStatus('idle'); setStatusMessage(''); } }}
              onRelayApiUrlChange={(v) => { setDraftRelayApiUrl(v); if (saveStatus !== 'idle') { setSaveStatus('idle'); setStatusMessage(''); } }}
              onModeChange={handleModeChange}
              onPolicyChange={setDraftPolicy}
              onOpenPrivacy={() => {
                const origin = settings.webOrigin;
                if (origin) {
                  void window.electronAPI.openExternal(`${origin.replace(/\/$/, '')}/privacy`);
                }
              }}
              lrStatus={lrStatus}
              lrPort={lrPort}
              localRelayAvailable={lrAvailable}
              configUrlPointsToLocal={configUrlPointsToLocal}
              saveStatus={saveStatus}
              statusMessage={statusMessage}
              onFillLocal={handleFillLocalRelayUrls}
            />
          )}

          {activeSection === 'localRelay' && (
            <LocalRelaySettings
              status={lrStatus}
              available={lrAvailable}
              port={lrPort}
              autoStart={lrAutoStart}
              error={lrError}
              logs={lrLogs}
              logRef={logContainerRef}
              loading={lrLoading}
              onPortChange={(p) => { setLrPort(p); setLrError(''); }}
              onPortSave={handleLrPortSave}
              onAutoStart={handleLrAutoStart}
              onStart={handleLrStart}
              onStop={handleLrStop}
            />
          )}

          {activeSection === 'fileHandling' && (
            <FileHandlingSettings
              platform={sysInfo?.platform}
              paths={uploadPaths}
              defaults={uploadPathDefaults}
              onPathsChange={setUploadPaths}
              onSelectPath={handleSelectPath}
              onOpenPath={handleOpenUploadPath}
              onResetPath={handleResetUploadPath}
              isSaving={isSavingPaths}
              saveStatus={pathsSaveStatus}
              saveError={pathsSaveError}
              hasDraft={hasUploadPathsDraft}
              onSave={handleSaveUploadPaths}
            />
          )}

          {activeSection === 'about' && (
            <AboutSettings sysInfo={sysInfo} />
          )}
        </div>

        {/* ── 未保存变更 sticky footer ── */}
        {connectionFooterVisible && (
          <div className="sticky bottom-0 flex items-center justify-between gap-4 border-t border-border/60 bg-surface-canvas/95 px-6 py-3 backdrop-blur">
            {saveStatus === 'error' ? (
              <p role="alert" className="min-w-0 text-sm text-danger-text">
                保存失败，修改仍保留在草稿中：{statusMessage || '请稍后重试'}
              </p>
            ) : (
              <span className={`text-sm ${connectionUrlError ? 'text-danger-text' : 'text-muted-foreground'}`} role={connectionUrlError ? 'alert' : undefined}>
                {connectionUrlError || (isSaving ? '正在保存…' : '有未保存的更改')}
              </span>
            )}
            <div className="flex shrink-0 items-center gap-2">
              <Button variant="ghost" onClick={handleDiscardConnection} disabled={isSaving}>丢弃</Button>
              <Button variant="primary" onClick={handleSaveConnection} disabled={isSaving || Boolean(connectionUrlError)}>
                {isSaving ? '保存中…' : '保存'}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
