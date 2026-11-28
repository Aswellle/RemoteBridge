import path from 'path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  esbuild: {
    // 与 Next.js 一致使用 automatic JSX 运行时，避免测试中 "React is not defined"
    jsx: 'automatic',
  },
  test: {
    globals: true,
    environment: 'happy-dom',
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      include: ['src/**/*.{ts,tsx}'],
      // 当前基线：语句/行约 9.8%、分支约 63.7%、函数约 34.7%（大量 UI 组件
      // 尚无单测）。先按略低于基线的值防止回退，后续补测再逐步上调。
      thresholds: {
        statements: 8,
        branches: 58,
        functions: 30,
        lines: 8,
      },
    },
  },
});
