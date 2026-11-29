import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';

export default defineConfig([
  ...nextVitals,
  {
    rules: {
      // react-hooks 7 新增的编译器导向规则。现有 19 处 effect 内同步 setState
      // 属于数据加载与状态同步，需要单独重构并用真实数据流验证；先降为
      // warning 保持可见，避免在框架升级中夹带高风险的行为改动。
      'react-hooks/set-state-in-effect': 'warn',
      // 死代码回归门禁：未使用变量/导入/局部绑定直接失败（下划线前缀豁免）
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
    },
  },
  globalIgnores(['.next/**', 'out/**', 'build/**', 'next-env.d.ts']),
]);
