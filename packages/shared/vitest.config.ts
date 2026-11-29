import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      // Vitest 5 会把 coverage.include 当作“纳入所有匹配文件”，从而把未引用模块
      // 计入分母；不设置 include 时只统计测试实际导入的源码，与升级前口径一致。
      exclude: ['src/index.ts'],
      // Vitest 5（v4 起重写的 V8 provider）按 AST 精确重映射，覆盖率口径与 2.x
      // 不同；新口径基线约 86/81/93/86，门槛略低于基线。
      thresholds: {
        statements: 80,
        branches: 75,
        functions: 85,
        lines: 80,
      },
    },
  },
});
