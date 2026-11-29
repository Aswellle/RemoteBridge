// ===== 主题切换（web） =====
// 调色板由 globals.css 定义（:root 暗色 / :root.light 亮色），这里只负责
// 在 <html> 上切换 .light 类并持久化到 localStorage。
// 各入口页面（连接页 / dashboard layout）挂载时调用 initTheme()，
// 设置页切换时调用 applyTheme()。
export type Theme = 'light' | 'dark';

const STORAGE_KEY = 'theme';

export function getSavedTheme(): Theme {
  if (typeof window === 'undefined') return 'light';
  const saved = localStorage.getItem(STORAGE_KEY);
  return saved === 'dark' ? 'dark' : 'light';
}

export function applyTheme(theme: Theme): void {
  if (typeof window === 'undefined') return;
  const root = document.documentElement;
  // 切换瞬间抑制全站过渡，避免所有 transition-colors 同时补间的"扫过"动画
  root.classList.add('theme-switching');
  root.classList.toggle('light', theme === 'light');
  localStorage.setItem(STORAGE_KEY, theme);
  requestAnimationFrame(() => {
    requestAnimationFrame(() => root.classList.remove('theme-switching'));
  });
}

export function initTheme(): void {
  applyTheme(getSavedTheme());
}
