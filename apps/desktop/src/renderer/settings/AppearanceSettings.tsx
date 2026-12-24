/**
 * Appearance 设置页
 *
 * 设计规范 (Spec §25):
 * - 主题选择改为 Segmented Control: [ Dark | Light ]
 * - 选中项: subtle accent background + accent text
 * - ARIA radiogroup：roving tabindex + 左右方向键切换
 */
import { useRef } from 'react';
import { Section } from '../components/ui';
import { Moon, Sun } from 'lucide-react';
import { InstantSaveFeedback, SaveModelHint, type InstantFeedbackState } from './SaveModelHint';

export interface AppearanceSettingsProps {
  theme: 'light' | 'dark';
  onThemeChange: (theme: 'light' | 'dark') => void;
  /** 即时保存结果反馈（保存中 / 已保存 / 失败并已回滚） */
  feedback?: InstantFeedbackState | null;
}

const OPTIONS: Array<{ value: 'dark' | 'light'; label: string; icon: React.ReactNode }> = [
  { value: 'dark', label: '暗色', icon: <Moon className="[&>svg]:size-[18px]" aria-hidden="true" /> },
  { value: 'light', label: '亮色', icon: <Sun className="[&>svg]:size-[18px]" aria-hidden="true" /> },
];

export function AppearanceSettings({ theme, onThemeChange, feedback }: AppearanceSettingsProps) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const current = OPTIONS.findIndex((opt) => opt.value === theme);
    let next: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (current + 1) % OPTIONS.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (current - 1 + OPTIONS.length) % OPTIONS.length;
    if (next === null) return;
    event.preventDefault();
    onThemeChange(OPTIONS[next].value);
    refs.current[next]?.focus();
  };

  return (
    <div>
      <header className="mb-6">
        <h1 className="text-2xl font-semibold text-foreground">外观</h1>
        <p className="mt-1 text-sm text-muted-foreground">切换应用主题</p>
        <SaveModelHint mode="instant" />
        <InstantSaveFeedback feedback={feedback} />
      </header>

      <Section title="主题">
        <div
          className="inline-flex rounded-sm bg-surface-subtle p-0.5"
          role="radiogroup"
          aria-label="主题选择"
          onKeyDown={handleKeyDown}
        >
          {OPTIONS.map((opt, index) => {
            const isActive = theme === opt.value;
            return (
              <button
                key={opt.value}
                ref={(el) => { refs.current[index] = el; }}
                type="button"
                role="radio"
                aria-checked={isActive}
                tabIndex={isActive ? 0 : -1}
                onClick={() => onThemeChange(opt.value)}
                className={
                  'inline-flex items-center gap-2 rounded-sm px-4 py-2 text-sm transition-colors duration-120 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring ' +
                  (isActive
                    ? 'bg-accent-surface/10 font-medium text-accent-text'
                    : 'text-muted-foreground hover:text-foreground')
                }
              >
                {opt.icon}
                {opt.label}
              </button>
            );
          })}
        </div>
      </Section>
    </div>
  );
}
