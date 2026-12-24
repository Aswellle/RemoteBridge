import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles/globals.css';

// ===== 错误边界 =====
// 渲染期未捕获异常若无边界兜底，整个窗口就是永久白屏且用户无法自救
// （Electron 窗口没有地址栏/刷新键）。这里给出友好的恢复指引和重新加载按钮。
interface ErrorBoundaryState {
  error: Error | null;
}

class ErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('渲染端未捕获异常:', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex h-screen flex-col items-center justify-center gap-4 bg-background p-8 text-center text-foreground">
          <h1 className="text-lg font-semibold">界面渲染出错了</h1>
          <p className="max-w-md text-sm text-muted-foreground">
            界面遇到异常已停止渲染。你的共享目录与连接配置保存在本机，不会丢失；重新加载即可恢复。
          </p>
          <details className="w-full max-w-xl rounded-lg bg-card p-3 text-left text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none">查看技术详情</summary>
            <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono">
              {this.state.error.message}
            </pre>
          </details>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-sm bg-accent-solid px-6 py-2.5 text-sm font-medium text-primary-foreground transition-colors hover:brightness-110 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-ring"
          >
            重新加载
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
