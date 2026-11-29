# 其余依赖主版本盘点

- 日期：2026-11-29
- 基线：`a7d74d9`
- 命令：`pnpm outdated -r`、`pnpm list -r --depth 0`、`rg`
- 本表只做决策记录，不在本轮升级；每个主版本必须独立提交、独立验证。

## 明确暂缓的主版本

| 依赖 | 当前 | 最新 | 代码命中 | 风险 / 决策 |
|---|---|---|---|---|
| `framer-motion` | 11.18.2 | 14.14.0 | Web 5 个文件 | 跨 3 个主版本，动画/手势 API 与退出动画行为需逐页回归；暂缓 |
| `zustand` | 4.5.7 | 5.1.0 | Web 10 处 import | store/persist/selector 行为变化会影响会话恢复与订阅；暂缓 |
| `lucide-react` | 0.400.0 | 1.84.0 | Web + Desktop 36 个文件 | 图标 API/树摇/视觉回归面大，且会与 Tailwind 视觉改动混淆；暂缓 |
| `drizzle-orm` | 0.45.4 | 0.45.4 | Server 10 处 | 已是 0.45.x 最新，无需动作 |
| `better-sqlite3` | 12.11.1 | 13.2.0 | Desktop/Server 原生模块 | 仓库规则要求停留 12.x：13.x 无 `install` script 但有 `binding.gyp`，pnpm 会触发隐式 node-gyp 并失败；暂缓 |
| `vite` | 7.3.8 | 8.4.0 | Desktop 构建链 | 与 electron-vite 6 的兼容需单独验证；暂缓 |
| `@vitejs/plugin-react` | 5.2.0 | 6.3.0 | Desktop | 跟随 Vite 主版本；暂缓 |
| `@fastify/cors` / `@fastify/rate-limit` | 10.x | 11.x | Server | Fastify 插件主版本，需要独立路由/限流回归；暂缓 |
| `@node-rs/bcrypt` | 1.10.7 | 2.0.0 | Server PIN | 原生模块主版本，需要 ABI/性能/哈希兼容验证；暂缓 |
| `pino` | 9.14.0 | 10.4.0 | Server 日志 | 日志格式/传输 API 变化，非必要；暂缓 |
| `nanoid` | 5.1.16 | 6.0.2 | Desktop | ESM/Node 版本要求需验证；暂缓 |
| `msw` | 2.15.0 | 3.0.8 | 根测试工具 | 测试 mock API 变化，非本轮范围；暂缓 |
| `happy-dom` | 20.14.6 | 21.0.4 | Web 测试 | 测试环境主版本，需独立跑 Web 套件；暂缓 |
| `@testing-library/jest-dom` | 6.10.0 | 8.0.0 | 根测试工具 | 断言 API 变化，非本轮范围；暂缓 |
| `@types/node` | 22.x / 24.x | 26.x | 全仓库 | 跟随运行时 LTS 升级时统一处理；暂缓 |

## 可安全跟随的补丁版本（未执行）

`@fastify/websocket 11.3.0 → 11.3.7`、`@types/ws 8.18.1 → 8.18.2` 等补丁级更新
可在独立提交中处理；本轮不做，避免与 Tailwind / electron-store 混合。

## 结论

本轮只完成 Tailwind CSS 4、tailwind-merge 3、electron-store 12，以及独立的
overrides 范围治理。上表主版本均需要专项评估、独立提交和独立回滚点。
