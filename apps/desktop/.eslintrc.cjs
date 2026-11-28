/** @type {import('eslint').Linter.Config} */
module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  parserOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
  },
  plugins: ['@typescript-eslint'],
  extends: ['eslint:recommended', 'plugin:@typescript-eslint/recommended'],
  env: {
    node: true,
    es2022: true,
  },
  ignorePatterns: ['dist/', 'coverage/', 'node_modules/', 'test/'],
  rules: {
    // 代码库中已有大量显式 any 与动态数据结构，先不作为阻断项。
    '@typescript-eslint/no-explicit-any': 'off',
    // CommonJS 互操作（require）在 server/desktop 中存在。
    '@typescript-eslint/no-require-imports': 'off',
    '@typescript-eslint/no-unused-vars': [
      'warn',
      { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
    ],
    'no-console': 'off',
    // 事件回调中的空 catch 是有意的 fire-and-forget，不作为错误。
    'no-empty': ['error', { allowEmptyCatch: true }],
  },
  overrides: [
    {
      // 该文件通过 @ts-ignore 覆盖 Electron/Node 的内部模块加载 API，
      // 目标行在不同平台上不一定报错，改用 @ts-expect-error 会让类型检查失败。
      files: ['src/main/electron-binding.ts'],
      rules: { '@typescript-eslint/ban-ts-comment': 'off' },
    },
  ],
};
