import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      // 显式纳入全部 src 源码（含尚未被测试直接导入的模块），避免只统计
      // 被引用文件导致覆盖率虚高；index.ts 仅为 barrel 导出。
      include: ['src/**/*.ts'],
      exclude: ['src/index.ts'],
      // Vitest 5（v4 起重写的 V8 provider）按 AST 精确重映射；当前基线约
      // 92/85/95/94，门槛略低于基线以防止回退。
      thresholds: {
        statements: 90,
        branches: 83,
        functions: 93,
        lines: 92,
      },
    },
  },
});
