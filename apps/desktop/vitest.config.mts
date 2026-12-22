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
      // Vitest 5 会把 coverage.include 当作“纳入所有匹配文件”，从而把未引用模块
      // 计入分母；不设置 include 时只统计测试实际导入的源码，与升级前口径一致。
      // Vitest 5（v4 起重写的 V8 provider）按 AST 精确重映射，覆盖率口径与 2.x
      // 不同；新口径基线约语句 66%、分支 57%、函数 57%、行 68%，门槛略低于基线。
      thresholds: {
        statements: 62,
        branches: 52,
        functions: 52,
        lines: 64,
      },
    },
  },
});
