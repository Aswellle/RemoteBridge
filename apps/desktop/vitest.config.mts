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
    include: ['test/**/*.test.ts'],
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      include: ['src/main/**/*.ts'],
      // 当前基线：语句/行约 41%、分支约 67%、函数约 62%。门槛先按略低于
      // 基线的值设置，防止回退；后续补测试时再逐步上调。
      thresholds: {
        statements: 38,
        branches: 58,
        functions: 52,
        lines: 38,
      },
    },
  },
});
