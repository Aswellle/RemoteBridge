# Tailwind v3 Web 视觉基线

本目录保存 Tailwind CSS 3.4 时期的 Web 截图，用于 Tailwind CSS 4 迁移前后逐项对比。
截图只覆盖可稳定复现的页面与状态，不包含依赖真实 Host 数据的动态内容。

## 采集环境

- 基线提交：`50825bc`（另含采集脚本所需的两处非样式修复，见根提交历史）
- 操作系统：Windows 11（10.0.22631）
- Node.js：22.23.5
- pnpm：9.1.0
- Playwright：1.65.1，内置 Chromium 1255
- viewport：桌面 `1440x900`，移动 `390x844`
- deviceScaleFactor：1
- locale：`zh-CN`，timezone：`Asia/Shanghai`
- 截图前禁用 CSS 动画/过渡，并等待 `document.fonts.ready`

## 依赖服务

```sh
# relay（临时数据目录，避免污染真实数据）
RB_DATA_DIR=<temp> pnpm --filter @remotebridge/server dev

# web 生产构建
pnpm --filter @remotebridge/web build
pnpm --filter @remotebridge/web start

# Host 模拟器（默认 fixture：scripts/.e2e-fixtures）
RELAY_URL=http://127.0.0.1:3002 RELAY_WS_URL=ws://127.0.0.1:3002 node scripts/host-simulator.mjs
```

## 采集

```sh
node scripts/visual/capture-web.mjs tests/visual-baseline/tailwind-v3/web
```

采集过程通过 Host 模拟器的 `/pin` 完成真实配对。本地 web（3000）与 relay（3002）
不同源，生产 CSP 的 `connect-src 'self'` 会拦截配对请求，因此采集脚本使用
Playwright 的 `bypassCSP`（仅采集进程生效，不修改应用 CSP）。

## 截图清单

| 文件 | 状态 |
|---|---|
| `landing-dark-1440.png` | 连接页，暗色，1440x900 |
| `landing-pin-filled-dark-1440.png` | 连接页，已填连接码 |
| `landing-light-1440.png` | 连接页，亮色 |
| `landing-dark-390.png` | 连接页，移动宽度 |
| `dashboard-guard-dark-1440.png` | 未连接访问 dashboard |
| `dashboard-dark-1440.png` | 已连接概览，暗色 |
| `dashboard-light-1440.png` | 已连接概览，亮色 |
| `dashboard-dark-390.png` | 已连接概览，移动宽度 |
| `files-dark-1440.png` | 文件列表（进入 fixture 目录后） |
| `preview-text-dark-1440.png` | 文本预览弹窗 |
| `messages-dark-1440.png` | 消息页 |
| `upload-dialog-dark-1440.png` | 发送文件确认弹窗（预检超时后的稳定态） |
| `security-dark-1440.png` | 安全审计页 |
| `settings-dark-1440.png` | 设置页 |

`manifest.json` 记录采集时间、参数与文件列表。

## Desktop 截图

Desktop 本机无法重建 Electron 45 ABI 的 `better-sqlite3`，因此不启动 Electron 主进程：
先 `pnpm --filter @remotebridge/desktop build`，再用静态服务器加载
`apps/desktop/dist/renderer`，并在页面脚本执行前注入只读的 `electronAPI` mock。
这只用于视觉对比，不进入 IPC 或真实业务流程。

```sh
node scripts/visual/capture-desktop.mjs tests/visual-baseline/tailwind-v3/desktop
```

截图清单：`home`、`directories`、`clients`、`messages`、`security`、
设置页 `general/appearance/connection/local-relay/file-handling/about`，
以及 `home` 与 `appearance` 的亮色主题，均为 1440x900。

## 对比

```sh
python scripts/visual/compare-web.py \
  tests/visual-baseline/tailwind-v3/web \
  tests/visual-after/tailwind-v4/web

python scripts/visual/compare-web.py \
  tests/visual-baseline/tailwind-v3/desktop \
  tests/visual-after/tailwind-v4/desktop
```

脚本输出每张图的差异像素数与差异区域；有差异时在候选目录旁生成 `*.diff.png`。
差异必须逐张审阅，不能只看汇总数字。

## 已知限制

- Desktop 截图来自 renderer + mock，而非真实 Electron 主进程；主进程启动、preload、
  SQLite binding 与本地 Relay 的运行时验证仍需在具备完整 C++ 工具链的环境执行。
