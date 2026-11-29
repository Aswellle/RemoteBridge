# Tailwind CSS 4 迁移视觉审阅

对比目录：`tests/visual-baseline/tailwind-v3/`（迁移前）与 `tests/visual-after/tailwind-v4/`
（迁移后，生成物已加入 `.gitignore`，可用 README 中的命令重新采集）。

采集环境、viewport 与脚本见 `tests/visual-baseline/tailwind-v3/README.md`；两次采集使用同一台机器、
同一 Playwright Chromium、同一 mock 数据和同一截图参数。对比脚本仅用于定位差异，
0.1% 阈值是审阅触发线，不是自动验收线。

## Web

| 截图 | 差异占比 | 结论 |
|---|---|---|
| `dashboard-guard-dark-1440` | 0 | 一致 |
| `files-dark-1440` | 0.001% | 一致；`divide-y` 已按 v3 语义改写，行高不再偏移 |
| `messages-dark-1440` / `preview-text-dark-1440` / `upload-dialog-dark-1440` | < 0.001% | 一致 |
| `settings-dark-1440` | 0.002% | 一致（图标背景色 ±几级 RGB） |
| `dashboard-dark/light-1440`、`dashboard-dark-390` | 0.005%–0.009% | 一致的文本/图标抗锯齿差异 |
| `landing-dark/light-1440`、`landing-dark-390` | 0.16%–0.18% | 布局、字号、间距一致；背景渐变因 v4 插值舍入产生 ±1/255 色差，表单文字因图层合成方式不同出现亚像素抗锯齿差异 |
| `security-dark-1440` | 0.2% | 记录行数随采集会话变化（迁移后多一条），不是样式回归；表头、列宽、行高一致 |

说明：

- 落地页渐变使用 `bg-linear-to-br/srgb` 并保留 v3 的 `hsl(var(--secondary)/0.4)` 停点，
  避免 v4 默认 oklab 插值改变颜色；剩余差异为浏览器在 `in srgb` 路径上的舍入。
- v4 的 `/opacity` 使用 `color-mix(in oklab, …)`，与 v3 直接叠加 alpha 的结果可能相差
  1–6 级 RGB；语义色本身仍来自同一组 CSS 变量，未改变设计令牌。
- `divide-y` 在 v4 改为对非末项画下边框，会多加 1px 高度；已用
  `[&>*+*]:border-t [&>*+*]:border-border` 恢复 v3 的“从第二项起画上边框”语义。

## Desktop

| 截图 | 差异占比 | 结论 |
|---|---|---|
| `directories-dark-1440` | 0 | 一致 |
| `clients-dark-1440`、`security-dark-1440` | ≤0.001% | 一致（状态色/标签色的 v4 调色板转换） |
| `home-dark/light-1440` | 0.002% | 一致；`text-[13px]` 与 `text-[11px]` 显式 `leading-5`/`leading-4` 后，行高与 v3 相同 |
| `settings-*` | 0.007% | 设置侧栏选中项的 `bg-accent-surface/8` 在 v3 中不是合法 opacity 值（未生成），v4 开始生效；这是设计注释中原本就要求的低透明度选中态，属于修复而非回归 |
| `messages-dark-1440` | 0.006% | 同上：会话列表选中项的 `bg-accent-surface/8` 在 v4 生效 |

说明：

- Desktop 圆角令牌通过 `--app-radius-*` 桥接到 `--radius-*`，`rounded-sm` 仍为 8px、
  `rounded-xs` 仍为 6px，与 v3 配置一致。
- `shadow-sm` 已改为 `shadow-xs`（v4 的阴影 scale 改名），保持 v3 的 0 1px 2px 视觉。
- `duration-120` 在 v3 中未生成，v4 按数值生成 120ms；静态截图不受影响，
  运行时表现为设计令牌 `--dur-fast` 原本期望的过渡时长。
- Desktop 截图来自 renderer + `electronAPI` mock，未启动 Electron 主进程；
  主进程、preload、SQLite binding 与本地 Relay 的运行时验证另行记录。

## 结论

未发现未解释的布局、字号、圆角、间距或设计令牌变化。剩余差异均可归因于
v4 的颜色插值/调色板转换、亚像素抗锯齿、截图时动态安全日志行数，以及
v3 中本就不生效的 opacity 工具类在 v4 生效。Web 与 Desktop 的亮/暗主题、
桌面宽屏与移动宽度、表单、弹窗、文件列表和设置页均已逐张审阅。
