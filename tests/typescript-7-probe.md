# TypeScript 7 兼容性探针记录

- 日期：2026-11-29
- 生产基线：`ffe0736`（TypeScript `^6.0.3`）
- 探针 worktree：`D:\AI\remotebridge-ts7-probe`，分支 `probe/typescript-7`
- Node.js 22.23.5 / pnpm 9.1.0
- 探针版本：`typescript@7.0.2`（当前最新稳定 patch）
- `@typescript-eslint/parser` / `eslint-plugin`：8.74.0
  - 官方 peer：`typescript >=4.8.4 <6.1.0`
  - 未使用 `force`、`overrides`、`--legacy-peer-deps` 或关闭 peer 检查

## 探针范围

把根目录与四个 workspace 的 `typescript` 全部改为 `7.0.2` 后执行 `pnpm install`。
安装完成，但 pnpm 明确报告 `@typescript-eslint/*` 的 peer 不匹配：

```text
✕ unmet peer typescript@">=4.8.4 <6.1.0": found 7.0.2
```

## 结果

| 检查 | 结果 |
|---|---|
| `shared` `tsc --noEmit` | 通过 |
| `server` `tsc --noEmit`（先构建 shared） | 通过 |
| `desktop` `tsc --noEmit` | 通过 |
| `web` `tsc --noEmit` | 通过 |
| `apps/web` `next build`（Next 16 / Turbopack） | 通过 |
| `apps/desktop` `electron-vite build` | 通过 |
| `shared` Vitest 5（232 tests） | 通过 |
| `web` Vitest 5（140 tests） | 通过 |
| `pnpm lint`（ESLint 10.16.0） | **失败** |

失败的根因不是代码或 `tsc`，而是 typescript-eslint 在加载时主动拒绝 TS 7：

```text
typescript-eslint does not support TS 7.0.
Please see https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/#running-side-by-side-with-typescript-6.0 to run typescript-eslint using the TS 6 API.
See also https://github.com/typescript-eslint/typescript-eslint/issues/10940 for tracking typescript-eslint's support for TS >=7.1
```

## 结论

TypeScript 7 编译器本身与本仓库的四个 workspace、Next 16、electron-vite 6、
Vitest 5 兼容；唯一阻塞是 lint 工具链。typescript-eslint 8.74.0 的稳定 peer 范围
仍不包含 TS 7，且运行时直接抛错。因此：

- 生产分支继续使用 TypeScript 6.0.3，不调整任何 package manifest 或 lockfile。
- 探针 worktree 不合并；其依赖改动不进入生产 lockfile。
- 重新评估条件：typescript-eslint 稳定版本把 TS 7 纳入官方支持范围并移除运行时拒绝，
  然后重新执行本表全部检查（含 lint、Windows/macOS CI、Docker 构建）。
- 8.73 引入的 `projectService.EXPERIMENTAL_backend` 属于实验能力，不作为稳定支持依据。

探针结束后删除 worktree 与分支，生产工作区不受影响。
