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
      // Vitest 5 会把 coverage.include 当作“纳入所有匹配文件”，从而把未引用组件
      // 计入分母；不设置 include 时只统计测试实际导入的源码，与升级前口径一致。
      // Vitest 5（v4 起重写的 V8 provider）按 AST 精确重映射，覆盖率口径与 2.x
      // 不同；以下门槛按新口径略低于基线（语句/行约 48–50%、分支约 42%、
      // 函数约 48%）设置，防止回退，后续补测再逐步上调。
      thresholds: {
        statements: 44,
        branches: 38,
        functions: 42,
        lines: 45,
      },
    },
  },
});
