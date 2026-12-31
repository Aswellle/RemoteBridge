import { defineConfig } from 'vitest/config';

export default defineConfig({
  // 内联空 PostCSS 配置，阻止 Vite 搜索并加载 apps/desktop/postcss.config.js——
  // 该文件引入 tailwindcss，其依赖 picocolors 在当前 pnpm store 中缺失，
  // 会导致 vitest 在配置解析阶段直接崩溃（与本测试套件无关）。
  css: {
    postcss: {},
  },
  test: {
    globals: true,
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      // 显式纳入全部 src 源码（含尚未被测试直接导入的模块），避免只统计
      // 被引用文件导致覆盖率虚高。Vitest 5（v4 起重写的 V8 provider）按 AST
      // 精确重映射；当前基线约语句 68%、分支 65%、函数 61%、行 70%，
      // 门槛略低于基线以防止回退。
      include: ['src/**/*.{ts,tsx}'],
      thresholds: {
        statements: 65,
        branches: 62,
        functions: 58,
        lines: 67,
      },
    },
  },
});
