# pnpm 9 → 12 迁移探针记录

- 日期：2026-11-29
- 生产基线：`27bec35`（`packageManager: pnpm@9.1.0`，lockfileVersion 9.0）
- 探针 worktree：`D:\AI\remotebridge-pnpm12-probe`，分支 `probe/pnpm-12`
- Node.js 22.23.5
- 探针版本：`pnpm@12.23.0`

## 探针配置

1. `packageManager` 改为 `pnpm@12.23.0`。
2. `pnpm.onlyBuiltDependencies` 添加本仓库确实带 install/postinstall 的包：
   `better-sqlite3`、`electron`、`esbuild`、`msw`、`unrs-resolver`、`electron-winstaller`。
3. 执行 `pnpm install --lockfile-only`，不改动生产 worktree。

## 结果

探针未进入完整安装和测试阶段，原因如下：

1. pnpm 12 默认启用依赖发布时间下限策略，锁文件中的
   `caniuse-lite@1.0.30001829`（2026-11-28 发布）落在默认 cutoff 内，安装被拒绝：

   ```text
   ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION
   caniuse-lite@1.0.30001829 was published at 2026-11-28T12:21:05.000Z,
   within the minimumReleaseAge cutoff
   ```

   pnpm 12 自动向 `pnpm-workspace.yaml` 写入了
   `minimumReleaseAgeExclude: [caniuse-lite@1.0.30001829]`。是否接受该例外、
   还是调整 `minimumReleaseAge`，属于供应链策略决策，不能在依赖迁移中隐式决定。

2. 锁文件新增 `packageManagerDependencies.pnpm` 与全部 `@pnpm/exe.*` 平台包条目
   （+177 行），说明 pnpm 12 会把自身版本纳入锁文件管理；CI 的
   `pnpm/action-setup`、Docker 的 `corepack enable` 都会随 `packageManager` 改变，
   需要与锁文件作为同一回滚集合。

3. 本机 Docker daemon 未运行，无法执行迁移文档要求的
   `apps/server/Dockerfile` 与 `apps/web/Dockerfile` 构建验证。

## 结论

pnpm 12 可以安装，但其默认供应链策略、锁文件结构和原生依赖安装脚本授权都需要
单独决策和完整平台验证。生产分支继续使用 pnpm 9.1.0；本轮不改 `packageManager`
或锁文件。后续独立迁移时必须完成：

- 明确 `minimumReleaseAge` 策略与必要例外；
- 确认 `onlyBuiltDependencies` 覆盖所有原生依赖，`better-sqlite3` Node ABI 与
  Electron ABI 构建/缓存路径正常；
- 用 pnpm 12 重新生成锁文件并运行 frozen install、全 workspace 测试、lint、
  Windows/macOS CI、Docker 构建和桌面打包；
- 回滚时同时还原 `packageManager`、锁文件、`pnpm-workspace.yaml` 与 CI 安装步骤。

探针结束后删除 worktree 与分支，生产工作区不受影响。
