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
      // 显式纳入全部 src 源码（含尚未被测试直接导入的组件/模块），避免只统计
      // 被引用文件导致覆盖率虚高。Vitest 5（v4 起重写的 V8 provider）按 AST
      // 精确重映射；当前基线约 59/55/58/62，门槛略低于基线以防止回退。
      include: ['src/**/*.{ts,tsx}'],
      thresholds: {
        statements: 56,
        branches: 51,
        functions: 55,
        lines: 58,
      },
    },
  },
});
