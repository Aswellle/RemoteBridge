/**
 * General 设置页
 *
 * 设计规范 (Spec §24):
 * - Startup: Launch at startup (Switch)
 * - Window:  Minimize to tray (Switch)
 * - 键盘快捷键速查（Keyboard Shortcut Discoverability）
 * - 修改即生效（immediate mode）
 */
import { Section, SettingRow, Switch } from '../components/ui';
import { Monitor, PanelTop } from 'lucide-react';
import { InstantSaveFeedback, SaveModelHint, type InstantFeedbackState } from './SaveModelHint';

export interface GeneralSettingsProps {
  autoStart: boolean;
  minimizeToTray: boolean;
  onAutoStartChange: (val: boolean) => void;
  onMinimizeChange: (val: boolean) => void;
  /** 平台标识（darwin 显示 ⌘，其余显示 Ctrl） */
  platform?: string;
  /** 即时保存结果反馈（保存中 / 已保存 / 失败并已回滚） */
  feedback?: InstantFeedbackState | null;
}

export function GeneralSettings({
  autoStart,
  minimizeToTray,
  onAutoStartChange,
  onMinimizeChange,
  platform,
  feedback,
}: GeneralSettingsProps) {
  const mod = platform === 'darwin' ? '⌘' : 'Ctrl';
  const shortcuts: Array<{ keys: string; action: string }> = [
    { keys: `${mod} + 1 … ${mod} + 6`, action: '依次切换到连接状态、共享目录、客户端、消息、安全审计、设置' },
    { keys: `${mod} + ,`, action: '打开设置' },
    { keys: 'Tab / Shift + Tab', action: '在可交互控件间前进 / 后退移动焦点' },
    { keys: 'Esc', action: '关闭对话框或取消当前确认' },
  ];

  return (
    <div>
      <header className="mb-6">
        <h1 className="text-2xl font-semibold text-foreground">通用</h1>
        <p className="mt-1 text-sm text-muted-foreground">应用启动、窗口与后台运行行为</p>
        <SaveModelHint mode="instant" />
        <InstantSaveFeedback feedback={feedback} />
      </header>

      <Section title="启动" description="应用启动时的行为">
        <SettingRow
          icon={<PanelTop />}
          title="开机自启"
          description="系统启动时自动运行 RemoteBridge"
          control={<Switch checked={autoStart} onChange={onAutoStartChange} ariaLabel="开机自启" />}
        />
      </Section>

      <Section title="窗口与后台运行" description="关闭窗口时的生命周期行为">
        <SettingRow
          icon={<Monitor />}
          title="最小化到托盘"
          description="点击关闭按钮时隐藏到系统托盘继续接收远程访问；从托盘菜单选择「退出」才会完全退出（关闭本开关则点关闭即退出）。"
          control={<Switch checked={minimizeToTray} onChange={onMinimizeChange} ariaLabel="最小化到托盘" />}
        />
      </Section>

      <Section title="键盘快捷键" description="无需鼠标即可切换页面与关闭弹窗">
        <dl className="space-y-2.5 text-sm">
          {shortcuts.map((s) => (
            <div key={s.keys} className="flex items-center justify-between gap-4">
              <dt className="text-muted-foreground">{s.action}</dt>
              <dd>
                <kbd className="rounded-xs border border-border bg-surface-subtle px-2 py-0.5 font-mono text-xs text-foreground">
                  {s.keys}
                </kbd>
              </dd>
            </div>
          ))}
        </dl>
      </Section>
    </div>
  );
}
