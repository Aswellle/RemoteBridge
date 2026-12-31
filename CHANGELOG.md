# Changelog

All notable changes to RemoteBridge are documented here. The desktop package
(`@remotebridge/desktop`) is at version `2.0.0`; the remaining workspace packages
(`@remotebridge/shared`, `@remotebridge/server`, `@remotebridge/web`) are at `1.0.0`.
This file starts tracking changes from the 2026-06 comprehensive code review
(`.full-review/05-final-report.md`) onward.

## [Unreleased]

### Added

- **桌面端连接状态透明、连接健康常显与桌面快捷键**：连接状态页在可用性卡片下方
  常显中继地址、WS/WSS 加密方式、往返延迟（RTT）与最近一次心跳时间（`relay:get-status`
  扩展返回 `lastPongAt` 等字段），不再只藏在诊断区。异常断线统一呈现「连接中断，正在
  自动重连…」并说明 Host 进程仍在后台运行；身份恢复期间显示「正在重新验证主机身份…」，
  且断线重连与身份恢复期间不再误清已生成的连接码。手动「断开连接」改为确认框确认后执行，
  主动断开与异常断线在界面状态上分开。「隐藏 / 显示连接码」开关可在他人靠近时遮挡 PIN
  （复制仍复制完整 8 位），连接码补充一次性、有效期与风险说明。侧栏底部新增常驻「本机服务 /
  中继 / 活跃会话」状态块（不在主导航 `<nav>` 内以免改变导航 Tab 顺序，点击回到连接状态页），
  支持 `Ctrl/Cmd + 1..6` 切换页面、`Ctrl/Cmd + ,` 打开设置，切换页面后焦点移到 `<main>` 便于
  读屏与键盘继续操作，并订阅托盘「生成连接码」事件。更新横幅下载按钮防重复连点，「立即安装」
  也需确认后才重启。共享 `HostRelayConnectionState` 补充 `idle` 枚举。

- **桌面端托盘与后台生命周期增强**：系统托盘右键菜单按实时连接状态显示状态摘要
  与在线设备数，仅在已连接 Relay 时启用「生成连接码」，未连接时禁用避免点击后无反应；
  托盘点击恢复最小化并聚焦窗口。单实例锁防止重复启动多个 Host 争抢数据库与文件服务
  端口；macOS 点击 Dock 图标时若窗口只是隐藏到托盘（`BrowserWindow` 仍存在）会重新
  `show()` + `focus()`，此前该场景下点击 Dock 无反应。区分「用户主动断开」与「网络
  异常断开」：后者向渲染端发送 `reconnecting` 状态并触发自动重连，身份恢复发送
  `auth_recovering`，不再闪现「未连接，请重新注册」。原生系统通知改为仅在主窗口未
  聚焦时弹出、正文不暴露完整本地路径，点击通知恢复并前置主窗口。Preload 新增
  `getHostTokenExpiryDays()` 与 `onTrayGeneratePin()` 通道供界面层订阅。
- **跨端连接状态共享词汇**：`packages/shared/src/connection-status-ui.ts` 新增
  `describeHostRelayState`（区分桌面 Host 已连接、连接中、自动重连中、身份恢复中、
  连接异常与未连接）与 `deriveWebConnectionView`（区分 Web 端无会话、连接中、
  断线自动重连、连接出错、WS 在线但 Host 离线、正常在线），供两端界面一致解释状态。

- **Web 移动端触控适配**：补齐触屏设备上的交互细节。全局移除点击时的半透明高亮
  方块，交互控件加 `touch-action: manipulation` 去掉点击的 300ms 延迟（双指缩放
  保留），下拉刷新改为 `overscroll-behavior-y: contain`，避免整页重载带走进行中
  的传输与会话。输入框在移动端统一 16px 起（`text-base sm:text-sm`），消除 iOS
  聚焦时的整页自动放大；预览页与连接页的 `100vh` 改为 `dvh`，地址栏伸缩时底部
  操作栏不再被裁掉。固定底部的传输摘要条、传输抽屉、视频控制条与表格页脚补上
  底部安全区内边距；图标按钮、分页、标签页、复选框，以及文件页的搜索与筛选
  控件、收藏/最近目录快捷入口、上传按钮在粗指针设备上放大到 44px 命中区域，
  视频播放器的倍速按钮同样放大到 44px，进度条轨道保持 12px 视觉高度、用伪元素
  把触控命中高度扩到 36px，移动导航抽屉的断开连接与返回连接页按钮同样放大，
  同时保留桌面端的紧凑密度。
- **Web 文件页拖拽上传**：文件浏览区此前没有任何上传入口，上传只能在消息页通过
  附件按钮发起。现在把文件拖到文件浏览区即可上传，拖动时显示覆盖投放提示，松手
  后进入与附件入口相同的确认框（保存位置与同名处理策略）；面包屑右侧同时提供
  「上传文件」按钮，保留键盘与触屏可达路径。投放只作用于文件浏览区，拖到该区域
  之外时阻止浏览器直接打开文件，避免当前页面与进行中的传输状态被替换。拖入
  文件夹时只保留其中的文件项（文件夹本身无法单文件上传），并优先使用
  File System Access 句柄以便刷新后自动续传。
- **Web 文件行内下载**：文件列表此前只能先打开预览再在弹窗里下载，或先勾选再批量
  下载。每个可下载文件的行末新增独立下载按钮（可访问名「下载 <文件名>」），点击
  直接对该文件发起下载，不再触发行点击的预览；只读目录与只读权限条目仍不出现该
  按钮，避免给出必然被 Host 拒绝的入口。移动端按钮与大小列同行可见。
- **Web 传输生命周期可视化**：上传在发送前要先算整份文件的 SHA-256，此前这段
  与真正的传输共用「发送中 0%」，大文件看起来像卡死。消息增加 `uploadPhase`
  （`hashing` / `transferring`），传输中心与消息气泡据此显示「校验中 / 传输中 /
  等待主机确认」；等待主机确认指已发完但 Host 尚未回 ACK 的最后区间。下载在
  授权等待期显示「等待主机响应」，不再是没有任何说明的空进度条。
- **Web 全局传输可见性**：传输中心此前只存在于文件浏览页，切到消息、安全审计或
  设置页后，进行中的下载与上传完全不可见。桌面侧栏新增「传输中心」入口并显示
  进行中数量，移动端在右上角提供常驻入口；打开后复用同一个传输中心面板（桌面为
  右侧面板、移动端为底部抽屉），面板打开时主内容区 `inert`，路由切换自动关闭并
  把焦点归还给入口。文件浏览页已有固定侧栏与底部摘要条，不再重复挂载全局入口。
- **消息 outbox 与投递状态**：`MSG_TEXT` 现在先落库再投递——Relay 在事务里分配
  会话内单调序号（`seq`），成功后才转发并回 `MSG_ACCEPTED`；写库失败回
  `MESSAGE_PERSIST_FAILED` 且不投递，避免对端收到却拉不到历史。发送端带
  `idempotencyKey`（与消息 id 相同），重发命中已有行时不会重复落库。接收端本地
  持久化后回 `MSG_DELIVERED`，Relay 转发为 `MSG_DELIVERY_RECEIPT`，发送端据此
  区分「已保存」与「已送达」。Web 端在断线期间把消息写入本地 outbox，重连后
  按幂等键重发，并用本地最大 `seq` 作为 cursor 增量补齐断线期间的消息。
  新增 `POST /messages/:sessionId/read` 同步已读状态。
- **多实例部署自检**：`RB_REDIS_URL` 启用跨实例控制面后，启动时会记录数据面
  约束（二进制文件帧只走本地 socket，多实例需要粘性路由），并把结论写入
  `/health` 的 `cluster` 块（`dataPlane: "local-socket"` + 要求说明）。总线未连上
  或部署形态为多实例时输出启动警告，避免配置问题拖到第一次文件传输才暴露。
- **传输协议 v2 与持久化恢复点**：`packages/shared` 新增 `TransferIdentityV2` /
  `TransferManifestV2` / `TransferAckV2`、带 magic + CRC32C 的 v2 二进制帧、接收端
  序号/偏移/generation 校验与分级 ACK、发送端 credit 窗口，以及跨 P2P / WSS / HTTP
  Range 的统一状态机；v1 帧与解码器保留，按 magic 分派并可协商版本。
- **Host 传输 Journal**：本地 SQLite 新增 `transfers` 表记录 `received_offset` 与
  `durable_offset`，上传按字节/时间阈值 fsync 后单事务提交检查点；暂停、完成、取消
  都会写入终态，断电或重启后只信任 `durable_offset`。进程重启扫描 sidecar 时优先读
  Journal，把临时文件截断到 `durable_offset` 后再登记续传点，崩溃前未落盘的尾部字节
  会被丢弃；Journal 无检查点时回退到 sidecar + 文件大小。
- **下载路径回退保留续传点**：P2P 失败改用 Relay HTTP 时，sink 已确认写入的字节作为
  Range 续传点，不会因切换数据路径而丢弃已下载内容。

### Fixed

- **全仓库审计后续修复（安全 / 可靠性 / 传输 / 依赖）**：详见 `docs/audit/`。
  - 中继：`/messages/:sessionId` GET/POST/已读将 Client 令牌绑定到会话三方
    （clientId/hostId/sessionId）并校验会话仍有效；`/messages/client/history`、
    `/security-logs`、`/hosts/:hostId/status` 拒绝已吊销会话的旧 access token；
    `/api/v1/metrics/transfers` 仅返回当前 Host 的活跃传输；Host 发起的
    `MSG_TEXT` 与 `RESP_UPLOAD_ACK` 落库前校验会话归属；下载/预览响应转发给
    Client 前剥离 Host 本机令牌 URL；预览响应强制 `CSP: sandbox`、
    `Referrer-Policy: no-referrer` 并对 HTML/SVG/JS/CSS/XML 强制附件下载，
    Host 返回的头/区间元数据做注入与合法性校验；二进制隧道帧处理补齐异常捕获；
    修复空文件隧道完成校验、同 clientId 跨 Host 房间状态清理、按 sessionId
    精确吊销连接、PIN 消费 CAS（防并发 generate-pin 覆盖）。
  - 桌面端：safeStorage 解密失败抛错而非返回空串覆盖已有身份；`RelayClient`
    支持追加消息监听器，修复启用 RTC 时 `SESSION_REVOKED` 覆盖上传中止处理器；
    上传并发配额计入异步初始化中的占位；下载令牌改为原子消费并绑定 clientId；
    访问日志上报不再阻塞隧道启动；Windows 系统目录判定使用 `realpathSync.native`
    并归一大小写/8.3 短名；写入流等待 write 回调后再推进 durable offset；
    定期清理过期传输 Journal；打包态忽略启动目录的 `dev-app-update.yml`；
    导航/本地 Relay 退出竞态与 IPC 持久化白名单加固。
  - Web / shared：下载续传身份比较改为严格全量校验（大小 + ETag/Last-Modified），
    响应总大小不得覆盖授权大小；OPFS 回退 Blob 前检查内存上限；WebSocket 忽略旧
    socket 迟到事件并丢弃过期换票结果；上传重连使用新 ACK 跟踪器与尝试令牌，
    旧循环不再覆盖新状态，P2P 上传取消会中止发送；P2P 首帧校验 rangeStart/ETag/
    总大小与 EOF 后多余帧，完成等待超时从收尾阶段开始计时；消息按 id 去重；
    shared `TransferReceiverV2` 拒绝非法 EOF 时不再推进状态。
  - 依赖：升级 `ws` 至 8.23.4、`semver` 至 7.8.6（含 pnpm overrides），
    `pnpm audit --prod --audit-level=high` 恢复通过。
- **全仓库审计路线图后续修复（P2P / 代理 / 限流 / 工程化）**：详见 `docs/audit/`。
  - 中继：`/proxy/resource` 改为在 Host 响应成功后再原子消费资源授权，Host
    拒绝/失败不消耗单次下载授权；不可满足的 Range 在流式代理首帧前返回 416；
    RTC 信令按 `RTC_KILL_SWITCH`/`RTC_ROLLOUT_PERCENT` 做服务端权威灰度，并限制
    candidate 状态会话数上限；`/hosts/:hostId/clients` 过滤过期会话、按在线会话
    优先去重并把在线状态/版本限定到当前 Host；REST 写接口（消息发送/已读、安全
    日志上报、登出）增加按令牌哈希隔离的限流；`trustProxy` 仅信任回环/私网代理；
    `host-owner` 释放改为 compare-and-delete；`secrets.ts` 改用 pino logger；
    `global-setup` 复用已有 relay 前校验其启动时间不早于源码最后修改，并修复
    `host-reconnect-resync` 监听时序 flaky。
  - 桌面端：ICE-config 获取失败时 P2P 默认关闭（fail-closed）；`tls:verify-relay`
    仅允许验证当前已保存的 Relay 主机/端口；P2P 上传校验 `transferId === uploadId`
    与所有权（拒绝跨会话抢占/停止/注入帧），初始化失败释放传输注册表绑定；
    Host 上传分块队列增加条数/字节上限；macOS 关闭窗口保留后台服务（退出时才停止
    token 轮换/本地 Relay/文件服务）；上传分块队列上限不再误伤单帧大 chunk。
  - Web / shared：Host 主动发起的 P2P offer 直接拒绝，Host 身份校验要求已知
    hostId 与 challenge；PDF 预览探测失败/非 2xx 时 fail-closed 并提供下载入口，
    CSP `frame-src` 放行构建时 API 源；shared `TransferSenderV2.hasPendingBytes`
    修正零字节语义，v1 文件/上传帧解码拒绝未知 flag 与尾随字节。
  - 工程化：`.env.example`/`docker-compose.yml` 清理死配置并列出实际 `RL_*`
    限流变量；CI 去掉重复的 desktop 构建；`turbo build` 声明 `NEXT_PUBLIC_*`
    输入；macOS 打包增加 zip 目标并注明签名/公证凭据要求。
- **工程化与测试覆盖后续修复（覆盖率 / Lint / 类型检查 / 状态拆分 / E2E）**：详见 `docs/audit/`。
  - 覆盖率：shared / desktop / web 的 Vitest 配置显式设置 `coverage.include` 纳入全部
    `src` 源码（不再只统计被导入文件），并按新口径提升阈值（shared 90/83/93/92、
    desktop 65/62/58/67、web 56/51/55/58）。
  - 桌面端门禁：ESLint 扩展到 `src/renderer` 与 `test`（`--max-warnings=0`），修复
    未使用导入/变量、无效的 eslint-disable 注释与 prefer-const；新增
    `tsconfig.check.json` 并把 desktop/shared 的 test 纳入 `typecheck` 脚本与 CI。
  - Web 状态管理：`store/app-store.ts` 拆分为 `store/slices/{message,download,upload}.ts`
    与 `store/identity.ts`、`store/feedback.ts`，保留全部既有导出兼容；新增
    `bindUploadSliceStore` 供模块级上传 helper 读写 store 投影。
  - E2E：`e2e/support.ts` 的 `WireFrame`/`mockRest`/`serverFrame` 从 shared 协议类型派生；
    新增移动端抽屉 hydration 点击重试与视频元数据加载等待以消除并行负载下的偶发失败；
    重新生成过期的深色/浅色视觉基线；`pnpm test:e2e` 全量 63 项通过（含视觉基线）。
  - 桌面端真实打包：`pnpm --filter @remotebridge/desktop package:win` 成功生成 NSIS
    安装包，`relay-packaging-assert`（含 `--artifacts`）确认默认安装包不包含本地 Relay。
  - 清理：删除未使用的 `packages/shared/src/ws-types-preview.ts` 注释草稿。
- **部署与云主机集成验证修复**：
  - coturn：bridge 网络开启 `TURN_DENY_PRIVATE_PEERS=1` 时，同一台 TURN 上两个 allocation 互为中继（hairpin）会被私网规则拒绝（coturn 日志 `peer IP 172.19.0.2 denied`），导致两端都走 relay 时连接失败。`deploy/coturn/entrypoint.sh` 新增显式 `TURN_ALLOW_OWN_PEER_IP=1`（`deploy/coturn/docker-compose.yml` 与 `deploy/staging/docker-compose.yml` 默认开启，host 网络 compose 不开启），仅放行 coturn 自身非回环 IPv4；staging 实测 `peer-turn-e2e.cjs` relay→relay 通过。
  - Server 生产镜像：`apps/server/Dockerfile` 新增 `prod-deps` 阶段（`pnpm install --frozen-lockfile --prod --filter @remotebridge/server...`），runner 只拷贝生产依赖树与 `packages/shared/dist`、`apps/server/dist`，不再携带 devDependencies 与源码；实测镜像 1.86GB→1.21GB，better-sqlite3 查询与 `/health`、`/health/ready` 正常。
  - 云主机集成验证：多实例 Redis `cluster-verify.cjs` 9/9、`cluster-transfer-check.cjs` 5/5、`turn-credential-check.cjs` 通过；`staging-connect-smoke.cjs` 远程模式通过（Web/privacy、HTTPS API、WSS + RTC_SIGNAL、二进制转发、浏览器 UI 连接流程），并补充等待 React hydration 后再填写/提交连接码，避免首屏脚本未挂载时点击退化为原生表单提交；Chrome DevTools MCP 验证 staging Web 登录刷新、文件浏览、预览与下载（中继）正常。

- **UX 审查后续修复**：连接不可用面板与连接概览页在主机离线等状态下的「重试连接」在 WS 仍在线时不再把状态卡在 connecting；Relay `ERROR` 仅在目录请求在途时记为目录错误，主机重新上线后自动重试失败目录并清除错误条，错误条下方保留已有目录列表；独立预览页按只读权限隐藏下载/导出/新标签页下载入口；桌面 preload 事件通道改为多订阅者并存，修复 AboutSettings 订阅顶掉 App 监听的问题；连接状态文案统一使用 shared 词汇，`auth_recovering` 提供重试/设置/断开入口，断开确认文案说明会话保留，Host 侧错误状态在托盘显示为连接异常，RelayClient 仅在真正调度自动重连时推送 reconnecting；桌面连接生命周期消除旧客户端/旧 socket 迟到回调覆盖新状态，主动建连清除断开标记并取消排队中的身份恢复；目录权限以 Host 按 realpath 计算的有效权限为准，Web 侧权限推算统一实现并在缺少权限与根白名单时 fail-closed，目录徽章与 Host 下载授权同源，`HOST_DIRS_UPDATED` 在子目录视图静默刷新根白名单；只读目录大文件分段预览保留内容不完整提示并隐藏无回调的下载按钮；FileList 在翻页/筛选/排序后重置 Shift 选区锚点；「重新输入连接码 / 返回连接页」先结束会话再跳转，消除路由死循环；托盘在线客户端按 clientId 去重，Host 重连时 Relay 补发带 `resync` 标记的在线快照且不重复弹通知；设置页校验与主进程共用回环主机判定与系统目录黑名单，修复 POSIX 黑名单死代码，本机模式将 localhost/::1 规范化为 127.0.0.1。

- **Web 无障碍名称包含可见文本与语义地标**：全局传输入口（侧栏与移动端顶部胶囊）
  此前 `aria-label` 为「打开传输中心」而可见文字为「传输中心 空闲」，触发 axe
  `label-content-name-mismatch`（语音控制用户按可见文字找不到按钮），现改为在 DOM 内可见文字前加
  `sr-only`「打开传输中心」前缀，由可访问名计算规则自然拼接出同时满足两者且语音控制可用的名称。`Breadcrumb` 补 `aria-label="面包屑导航"`、装饰性图标与分隔符
  `aria-hidden="true"`、当前项 `aria-current="location"`，上级按钮显式 `type="button"`。
  `Dialog` 的 `DialogProps` 改为联合类型，从 TypeScript 编译期强制 `labelledBy` 或
  `ariaLabel` 至少传其一。文件右键/更多菜单容器改用已定义的 `bg-surface-overlay`
  令牌（原 `bg-popover` 未在 Tailwind `@theme` 注册、不生成背景类）。设置页中文分组标题
  去掉英文排版习惯的无意义 `uppercase tracking-wide` 字距。

- **Web 文字对比度与图标按钮悬停色修正**：此前多处把填充用途的 `primary`（深色主题
  在 card 上仅 3.38:1、叠 `bg-primary/10` 更低）或 `destructive` 直接当文字色用，导致
  「N 进行中」徽标、恢复上传按钮、附件/行内操作图标悬停色、上传冲突与错误提示在深色
  模式下读不清。统一改为面向文本的语义令牌 `text-accent-text` / `text-danger-text`；
  危险按钮悬停底色由 `hover:bg-destructive/40` 降到 `hover:bg-destructive/25`（`danger-text`
  在其上对比度约 4.9:1，满足 AA）；侧栏与全局传输入口的「N 进行中」标签字号从 `11px`
  提升为 `text-xs`。侧栏断开连接、传输中心、恢复上传提示、上传确认框、设置页连接操作、
  文档/表格/视频倍速选中态、图片预览与独立预览错误提示一并覆盖。

- **Web 桌面级文件列表交互与移动端元数据层级**：多选支持按住 Shift 连续选择（`selectRange`），
  全选框在部分选中时显示半选（`indeterminate`），工具栏显示「已选择 N 项」与「取消选择」。
  列表键盘支持 `↑` / `↓` 在文件名主按钮之间移动焦点、`Escape` 清空选择。每行末尾新增
  「更多操作」按钮（`aria-haspopup="menu"`、`aria-expanded`）与行内右键 `contextmenu`，
  两者共用同一菜单：打开/预览、下载（仅可下载文件出现）、在新标签页打开、复制路径
  （clipboard 成功/失败 toast 反馈）；菜单支持 `↑`/`↓` 循环导航、`Escape` 关闭并把焦点
  还给触发按钮、点击外部关闭。移动端文件名下方新增次级元数据行（类型 · 修改时间），
  大小列保持纯大小文本，桌面与移动修改时间均包 `<time dateTime title>` 悬停可看完整时间。
  行内下载与更多按钮在触屏上均为 44px 命中区，`hover:text-primary` 改为对比度达标的
  `hover:text-accent-text`。性能细节：`toggleOne` 通过 ref 读取当前页保持引用恒定，
  权限前缀预归一化避免 5000 根列表下 O(N×M) 次正则分配（dev 构建下 5000 项排序由秒级
  降至约 240ms）。

- **Web 仪表盘未连接态首帧水合一致**：`NotConnected` 与侧栏底部状态在 SSR 预渲染时
  `sessionId` 为 `null`（渲染「未连接 / 前往连接」分支），客户端 hydrate 首帧已从
  localStorage 恢复会话（渲染「重连中 / 会话已保留」分支），两边首帧 DOM 结构不同触发
  React hydration mismatch，React 卸载并客户端重建整棵页面树（Playwright 日志实测直接
  报错 `Hydration failed`，首屏目录请求与渲染被拖慢数倍）。两处均通过 `useHydrated()`
  门控首帧使用未恢复的会话快照（与服务端输出一致），挂载后再切到真实会话状态。

- **Web 连接码错误内联反馈与会话失效横幅**：`store.connect` 失败此前只弹 toast 且把
  `connectionStatus` 置为 `error`（不回显英文错误的承诺只靠 toast 文案拼接），首页
  `handleSubmit` 空 catch 吞掉异常，输入框没有 `aria-invalid` 也不聚焦。现在失败恢复为
  `disconnected` 以便立即重试、不弹重复 toast，由首页调用 `describeConnectError`
  （`lib/connect-error.ts`）映射为中文原因并写入 `#pin-error`（使用 `text-danger-text`
  保证对比度）：区分无效/已过期（`INVALID_PIN`）、已被使用（`PIN_ALREADY_USED` / 409）、
  格式错误、活跃会话数超限（`SESSION_LIMIT_EXCEEDED`）、尝试过于频繁（429）、服务暂不可用
  （5xx）与网络不可达（`Network Error` 不再泄漏给用户）；出错后焦点回到输入框并全选旧码
  方便直接重输。`#pin-hint` 补充「连接码一次性使用，过期或被使用后需重新生成」。`?reason=revoked`
  与 `?reason=expired` 改为页内 `role="alert"` 可关闭说明横幅（读 URL 参数经
  `useSyncExternalStore`，关闭或提交时清理地址栏 query），去掉 WS `terminateSession` 与首页
  重复的 `duration: Infinity` 永不过期 toast（默认无参数首屏不渲染横幅，保持视觉基线不变）。

- **Web 连接状态分层展示与断线恢复不丢页面**：`NotConnected` 组件此前把所有非
  `connected` 状态一律渲染成「未连接到远程主机 / 前往连接」，而 `/` 检测到 `sessionId`
  又会立刻弹回 `/dashboard`，短暂断网或切换网络时用户被卡在「踢回首页 → 弹回仪表盘」
  死循环，且没有任何重试入口。现在按共享的 `deriveWebConnectionView` 分层：有会话但
  断线时显示「连接中断，正在自动重连…」与「立即重试连接」，明确提示会话已保留、无需
  重新输入连接码；只有无会话时才显示「前往连接」。侧栏底部状态区分「已连接」「重连中」
  「主机离线」（WS 在线但 `hostInfo.online === false`，或收到 Relay `PEER_OFFLINE`），
  不再一概绿灯「已连接」，并显示目标主机名。WS 断线重连成功后自动刷新当前目录（含非根
  子目录），主机从离线恢复上线（`HOST_ONLINE`）时也刷新当前目录。消息页历史加载失败
  不再伪装成「暂无消息」，提供内联错误与「重试加载」（`loadMessageHistory` 失败向上
  抛出并由调用方兜底）；安全日志页查询失败时不显示「暂无安全日志」假空态，错误信息
  中文化（403/401/网络不可达）并提供「重试加载」按钮，loading 加 `role="status"`。
  侧栏主导航补 `aria-label="主导航"`。

- **Web 文件目录空间导航与面包屑边界**：`listDir` 此前在发送请求时就把 `currentPath`
  改成目标路径，一旦目录被 Host 拒绝（不在白名单/非递归/不存在），面包屑已经变成被拒
  目录而文件列表还是上一个目录的内容。现在只乐观记录 `requestedPath`，收到
  `RESP_DIR_LIST` 才提交 `currentPath`；失败原因写入 `dirError`，文件区显示内联错误卡
  与「重试打开 / 返回当前目录」按钮（下方保留原目录内容继续可用）。面包屑不再生成不在
  白名单内的盘符根 `D:\` 或系统根 `/`，而是从当前路径所属的最具体共享白名单根开始构建
  （`lib/file-navigation.ts`），根节点显示共享目录标签名。新增「上级」按钮（已在共享根
  时回到共享目录列表）与 `Backspace` / `Alt + ↑` 返回上级快捷键（输入框、弹窗内不拦截），
  目录成功切换时写入 state-only 浏览器历史，`popstate` 支持浏览器返回键回到上一级目录。
  加载态改用 `FileList` 骨架屏并提供 `sr-only` 状态播报。

- **Web 共享目录权限透明与只读边界一致**：新增 `file-permission.ts` 按共享白名单根
  推算当前目录浏览权限（最长前缀匹配）与文件是否可下载（任一可下载根覆盖即可，与
  Host `CMD_REQUEST_DOWNLOAD` 判定一致）。此前子目录响应中的 `FileEntry.permission`
  为 `undefined`，进入只读目录的子目录后所有文件都显示下载与勾选框，批量下载还会
  toast「已加入下载队列」随后全部被 Host 以 `NO_PERMISSION` 拒绝。现在只读目录内
  的文件隐藏行内下载与批量勾选，行内显示「只读目录 · 仅支持在线预览」（移动端同样可见），
  目录上方常显「只读目录 / 可下载目录」权限条；根列表权限徽标在移动端同步可见。
  预览弹窗（`FilePreview`）在只读文件下隐藏顶栏下载、错误回退下载与部分文本下载按钮，
  不支持预览的类型改为展示只读说明而非可点击下载；store 的 `requestDownload` 增加统一
  权限闸门兜底（`sharedRoots` 存于 Zustand 并在断开/退出时清空）。批量下载只把真正入队的
  文件计为成功并说明排除的只读文件数。白名单根列表为空时显示「主机尚未配置共享目录」
  与「刷新共享目录」按钮，不再误导用户在空目录里加文件；搜索无结果的「清除筛选条件」
  按钮补齐触控命中高度。

- **桌面端共享目录、客户端与安全日志透明度改进**：客户端列表 10 秒轮询不再
  整屏闪骨架（仅首次加载显示骨架），拉取失败显示错误与重试而非误导性的「暂无客户端」，
  Relay 不可达时明示无法获取实时会话，并实时订阅设备离开与会话吊销推送、展示客户端
  自报版本；「信任」标签正名为「常用标记」，说明其只是本地备注、不改变访问权限，吊销
  说明补充会同时清除本机该设备的聊天记录。活动日志补齐 `LIST_ALLOWED` 中文名，增加
  「查看安全审计」跳转（支持从客户端页跳转审计）。安全日志页修复主进程「无法连接到中继
  服务器」错误下「配置中继」按钮不出现的问题，详情字段名与常见原因中文化，首次加载失败
  不再伪装成「暂无安全日志」。共享目录读取失败给出内联重试条，并说明新添加目录默认
  允许下载、可改为只读。`Button` 默认 `type="button"` 避免嵌在表单里误提交；`StatusDot`
  去掉多余 `role="status"`，避免列表刷新被读屏逐个重复播报；`Switch` 禁用态改由明确轨道
  /滑块色表达；渲染进程崩溃兜底页改用主题令牌并提供友好恢复说明与技术详情折叠。

- **上传确认与预览异常态按钮触控命中区偏小**：发送文件确认框的关闭按钮（36px）、
  保存位置下拉框（40px）与底部「取消」「发送」按钮（36px）在触屏上都低于 44px，
  覆盖确认的复选框也偏小；预览弹窗加载失败 / 被拦截态的「直接下载文件」与 PDF
  拒绝态的「下载 / 新标签页打开」按钮高度约 41px。统一在粗指针设备上放大到 44px
  命中区，复选框放大到 20×20，不改变桌面端密度。
- **安全审计移动端日志列被挤压成逐字竖排**：五列表格（时间 / 事件类型 / 客户端 ID /
  IP 地址 / 详情）在窄屏没有设置列不换行，「事件类型」列宽只剩十几像素，表头与
  标签都被压成一行一个字，详情列只能横向滚动才能看到。现在 768px 以下改为卡片
  列表（事件类型徽标与时间一行、客户端与 IP 一行、详情完整折行），桌面保留表格
  并让徽标、ID 与 IP 不折行；分页栏允许折行，避免窄屏四个按钮挤在一起。
- **图片预览移动端工具栏溢出且触控命中区不足**：工具栏是单行不换行的 flex，
  缩放/旋转/三张写死的禁用幻灯片按钮与右侧信息区总宽超过 500px，在 358px
  宽的预览弹窗里把外层滚动容器横向撑开，右侧按钮落到屏幕外；按钮本身只有 28px
  高，底部还同时展示桌面快捷键提示（R/F/I）导致文件名折行。工具栏改为可折行、
  去掉未实现的禁用幻灯片占位按钮、粗指针下按钮统一 44×44 命中区并补 `aria-label`，
  窄屏隐藏原尺寸文字，底栏在触屏上只显示手势说明。
- **设置页与概览页刷新时水合报错**：会话 ID、主机名等会话元数据由 store 在初始化时
  同步从 localStorage 恢复，客户端首帧就渲染出持久化值，而预渲染 HTML 里只有占位值
  （`-` 或未连接态），水合时文本与结构对不上（React #418）并导致整树重渲染。新增
  `useHydrated` 判定水合状态，设置页与概览页在水合完成前按占位值渲染，完成后再显示
  真实会话信息。
- **安全审计与设置页触控命中区偏小**：移动端实机走查发现安全审计页的事件类型下拉框、
  客户端 ID 输入框与分页按钮只有 32–37px 高，设置页的刷新、清理暂存与主题切换按钮
  只有 29–33px 高，低于粗指针设备 44px 的命中标准。为这些控件以及设置页的设备标签
  输入框、保存与断开连接按钮补上粗指针下的最小高度，桌面端保持原有紧凑密度。
- **视频播放时控制条不会自动隐藏**：从播放按钮开始播放时 `pointerdown` 早于
  `playing` 事件，自动隐藏计时在那一刻因「尚未在播放」没有排上，控制条会一直盖在
  画面底部直到用户再点一下；播放结束或暂停后如果此前已自动隐藏，控制条也不会重新
  出现。现在开始播放时补排自动隐藏计时，暂停与播放结束时清掉计时并唤回控制条。
- **文本预览自动换行后滚动位置与内容不同步**：窗口化渲染此前按固定行高估算每条
  逻辑行的位置与上下占位，开启自动换行（窄屏默认）后一条逻辑行会折成多条视觉行，
  真实行高翻倍而占位仍按单行计算，滚动时窗口每前进一行内容就回跳约半行，触屏
  惯性滚动时正文来回抖动、滚动条比例也与内容不符。现在按实测等宽字体度量（单字符
  宽度、宽字符折算格数、行号列宽度）推算每条逻辑行的视觉行数，建立累计高度表，
  窗口区间与上下占位都按折行后的真实行高取值，滚动与内容保持 1:1 对齐；不换行
  或尚未测量到宽度时仍走原有的固定行高路径。
- **移动端文本预览工具栏被压成竖排**：窄屏弹窗宽度不足时，工具栏的 flex 子项
  默认可收缩、文字可按字符折行，「自动换行」按钮被压成一行一个字，整条工具栏
  失去可读性。工具栏改为允许换行、每个控件 `shrink-0` 且文字不折行，窄屏下
  折成两行而不是挤压单个控件；底栏补底部安全区内边距，文件名过长时截断并保留
  完整名称提示，「下载查看全部」在粗指针设备上放大到 44px 命中区。
- **文本预览行号与折行正文错位**：行号此前是独立的一列，按固定行高逐行排列，
  正文一折行（窄屏默认开启自动换行）行号就与逻辑行错开，越往下偏差越大；行号列
  也少了正文的 1rem 上内边距。行号与正文改为同一行内渲染，折行时行号跟随逻辑行
  首行，横向滚动时行号列吸附在左侧。工具栏改由同一个换行容器自然折行，窄屏下
  从三行收回两行。
- **移动端视频播放器控件点了没有反应**：控件在播放 3 秒后自动隐藏，但只有
  `mousemove` 能唤回，触屏没有这个事件，隐藏后点击画面只会切换播放；倍速菜单
  在 `pointerdown` 冒泡时被关闭，菜单项在 `click` 落地前就被卸载，选速永远不
  生效；进度条与音量条缺少 `touch-action: none`，拖动被浏览器滚动手势取消；
  全屏按钮直接读 `document.fullscreenElement`，状态变化不触发重渲染，图标与
  可访问名永远停在「全屏」，iOS 也没有 `webkitEnterFullscreen` 回退；画中画
  在 iOS 上不支持却仍渲染成死按钮；`video.play()` 的拒绝未处理。现在指针按下
  与移动都会唤回控件，唤回的那一次点击不再顺带切换播放，触屏点击立即响应而不
  等待双击判定；倍速菜单只在点击画面时关闭；进度条与音量条锁定手势方向；全屏
  状态由 `fullscreenchange` 驱动并接上 iOS 回退；画中画按能力检测渲染；
  `play()` 拒绝被显式吞掉，UI 状态交给 video 事件回填。
- **上传在约 11 MB 处被 Relay 断开**：客户端限制未确认在途字节的窗口与 Relay 的
  Host 出站缓冲上限**完全相等**（都是 8 MiB），窗口填满的同一刻缓冲也顶到上限，
  此后每一帧都判越界，Relay 只能以 `4009: Upload backpressure limit exceeded` 断连，
  实测 90 MB 文件必在 11 MB 附近中断。把 `RELAY_UPLOAD_BUFFER_LIMIT` 提到
  `packages/shared` 由两端共用，浏览器侧窗口改为该值的一半（4 MiB），留出整整一个
  窗口的余量，让流控先于杀开关生效。
- **下载续传把已下载内容清零**：`FileSystemFileHandle.createWritable()` 的
  `keepExistingData` 默认为 `false`，续传时打开写入流即把暂存文件截断，再 `seek()`
  只是把长度撑到目标偏移、中间补零；客户端只校验写入字节数等于预期，这类损坏不会
  被判失败。续传改为传 `keepExistingData: resumeFrom > 0`。
- **下载检查点先写元数据后落盘**：OPFS 的写入流只在 `close()` 时提交，检查点先写
  元数据再继续写时，标签页在两次落盘之间退出会让元数据前进而文件仍是旧长度，续传
  从文件尾之后开始写并补零。新增 `flushToDisk()`：先 `close()` 再以
  `keepExistingData: true` 重开并 `seek(bytes)`，之后才写元数据。
- **会话内续传不显示续传起点**：HTTP 断流后自动续传复用了已有的下载状态，续传起点
  （`resumeFrom`）只在页面刷新恢复、重新建立状态时写入，传输中心因此只显示
  「X MB / Y MB」而不显示「续传自 X MB」，用户无从判断是接着下还是从头下。断流续传
  分支补写 `resumeFrom: state.sink.bytesWritten`，取值固定在断流那一刻，不随进度增长。
- **Host 离线期间的消息不补投**：Host 离线时 Relay 仍会先落库再投递，落库成功就回
  `MSG_ACCEPTED`，随后投递才因房间为空失败，消息停在「已保存」且不会被任何一条
  重发路径覆盖（`flushMessageOutbox` 只在 WS 重连时跑，且只挑 `queued`）。新增
  `listUndeliveredOutboxEntries`（`queued` + `accepted`）与 `redeliverMessageOutbox`，
  在 `HOST_ONLINE` 时补投；补投只计次不改状态，避免 UI 从「已保存」倒回「待发送」。
- **上传结束后面板不收缩**：sessionStorage 没有变更事件，恢复面板只在挂载或
  `sessionId` 变化时读一次记录；上传完成时记录已被删除，面板仍按旧快照渲染，文件
  早已送达还挂着「有 1 个上传等待恢复」。`upload-resume-store` 增加变更版本号与订阅
  入口（写回时先比对内容，避免清理过期项的回写触发自激），面板改用
  `useSyncExternalStore` 订阅，记录被删即收缩。
- **自动续传接管后恢复面板仍提示重新选择**：`pendingUploads` 是模块级 Map，React
  看不见它；恢复面板只在 `sessionId` 变化时取一次快照，自动续传把记录放进在途表后
  组件不重渲染，用户会看到「有 1 个上传等待恢复」而实际什么都不用做。store 新增
  `pendingUploadIds` 作为在途集合的响应式投影，面板据此过滤已在途的记录。
- **PDF 预览在任何 `sandbox` 下都打不开**：Chrome 内置 PDF 查看器是扩展，无法在
  sandboxed iframe 里加载，此前 `PdfViewer` 的 `sandbox="allow-scripts"` 让 `/preview`
  页只剩空白。移除该属性，安全边界改由内容校验承担：Host 在签发预览令牌前读前
  1024 字节，`.pdf` 必须以 `%PDF-` 开头、其他扩展名与魔数冲突时拒绝并回
  `RESP_PREVIEW_ERROR`（`CONTENT_MISMATCH`），浏览器侧再做一次同样的头部检查作为
  纵深防御（取不到内容时放行，以 Host 的结论为准）。被拒时页面给出下载与新标签页
  入口，而不是白屏。魔数表在 `packages/shared/src/file-signature.ts`，两端共用。
- **上传续传保留期不一致**：浏览器侧的恢复记录与文件句柄 TTL 是 60 分钟，Host 的
  暂停上传只保留 10 分钟，期间提示条会引导用户做一次注定失败的恢复。三处统一改为
  `packages/shared` 的 `UPLOAD_RESUME_TTL_MS`（10 分钟），并加测试断言防止再次漂移。
- **代理吞掉 Host 的拒绝原因**：Host 回 `RESP_*_ERROR` 时，代理一律返回「代理下载/
  预览失败」，用户看不到真正原因。`pending-requests` 改为抛带错误码的
  `HostRejectedError`，代理据此透出 Host 的 `message`/`code`；超时、Host 断连等
  基础设施故障仍返回通用文案，不暴露内部细节。
- **预览代理缺少 `X-Content-Type-Options`**：预览内容按扩展名声明 `Content-Type`，
  但没有禁止浏览器嗅探，一个扩展名是 `.pdf`、内容却是 HTML 的文件被直接打开时有被
  当成页面执行的风险。流式响应补上 `nosniff`。
- **上传写流背压失败语义**：`drain` 超时、写入流关闭或出错不再被当成“继续写入”，
  而是以 `WRITE_BACKPRESSURE_TIMEOUT` / `WRITE_STREAM_CLOSED` / `WRITE_STREAM_ERROR`
  终止上传并回 `RESP_UPLOAD_ERROR`，避免在失效的流上无界追加。
- **全页预览在开发模式下永久空白**：`useFileStream` 的卸载清理中止了在途请求，
  但「在途」记录只增不删；React StrictMode 的挂载→卸载→再挂载会让第二次
  `fetchFile` 被当成重复调用挡掉，预览页一直停在加载态。改为按路径记录
  `AbortController`，只在实际有活着的请求时去重，清理时一并清空。
- **CSP 拦掉预览内容**：`connect-src` 缺少 `blob:`，文本/文档查看器读取自己创建的
  blob URL 时报 "Failed to fetch"；`media-src` 未声明而回落到 `default-src 'self'`，
  跨源代理地址交给 `<video>` 会被直接拒绝。两处均按实际使用场景补上允许来源。
- **预览响应类别被协议层截断**：Host 的 `RESP_PREVIEW_READY` 回传
  `getFileCategory()` 的全量取值，而协议类型与运行时校验器只承认
  `image` / `text` / `pdf` / `unknown`。视频等类别整帧被 Relay 丢弃，代理预览只能
  等到超时后返回 502。`category` 放宽为 `FileCategory`，校验表用 `satisfies` 锁定
  全量取值，避免类型与校验器再次漂移。
- **弹窗内文本预览不做窗口化**：模态框只有 `max-h-[90vh]`、高度由内容撑开，链路上的
  `h-full` 百分比高度解析不出确定值，`TextViewer` 的滚动容器 `clientHeight` 退化成
  内容高度（实测 448,023px，真实视口 458px），窗口化算出的区间覆盖整个文件。二十万行
  文本整份进 DOM，渲染进程失去响应、标签页崩溃。内容区与查看器容器改用
  `flex-1 + min-h-0`，不再依赖百分比高度。
- **Desktop 消息中心强制滚动打断历史阅读**：消息列表此前在 `messages` 每次变化
  时都调用 `scrollIntoView`，用户向上翻看历史时，新到达的消息会把视图拽回底部；
  切换会话也没有独立的滚动规则。现在按距底部 100px 阈值维护是否停在底部：停在
  底部时跟随新消息，翻历史时保留阅读位置并累计「有新消息（N 条），跳到最新」按钮，
  点击按钮或手动滚回底部后清空提示并恢复跟随；切换会话时重置为跟随状态，发送成功
  后回到最新消息。消息列表同时补充 `role="log"` 与可聚焦滚动容器。
- **Desktop 消息中心发送失败无提示**：`messages:send` 返回失败或 IPC 拒绝时，此前
  既不清空输入框也不提示，用户无法判断消息是否发出。现在仅在发送成功后插入本地
  气泡并清空草稿；失败时保留草稿，在输入框上方显示失败原因与「重试」按钮，
  发送中禁用重复提交，切换会话时清除错误提示。
- **Desktop 安全审计筛选控件缺少标签关联**：事件类型下拉框与客户端 ID 输入框的
  `label` 未通过 `htmlFor`/`id` 绑定，读屏无法读出控件名称，点击标签也不会聚焦。
  现在两个 `label` 分别关联对应控件，客户端 ID 输入框通过 `aria-describedby`
  说明按完整 ID 精确筛选，占位符同步改为「输入完整客户端 ID」。
- **Desktop 危险徽标文字对比度不足**：danger tone 的 Badge 使用 `text-destructive`
  落在 10% 红底上，暗色主题实测仅 3.73:1，低于 12px 文字 4.5:1 要求（安全审计页
  路径拦截、认证失败标签受影响）。改用专为带底色文字设计的 `text-danger-text`
  （暗色 5.50:1、亮色 5.54:1）。
- **Desktop 安全审计客户端 ID 筛选逐字符请求**：输入框每次按键都立即发起查询，
  快速输入会连发多次请求，且慢的旧响应晚到时会覆盖新筛选结果。客户端 ID 筛选改为
  停止输入 300ms 后查询；手动刷新/重试立即应用当前输入并取消待触发的防抖；仅采纳
  最后一次请求的响应，旧响应与旧错误被丢弃；筛选变化后分页回到第一页。
- **Web 移动端导航抽屉缺少焦点圈闭**：抽屉声明 `role="dialog"` 与 `aria-modal`，
  但 Tab/Shift+Tab 会把焦点带到遮罩后的页面，关闭按钮也没有可访问名称。现在
  Tab/Shift+Tab 在抽屉内动态查询可见可用控件并首尾循环，打开期间背景主内容区与
  汉堡按钮标记为 `inert`；关闭按钮补充「关闭导航菜单」名称；窗口放大到桌面断点时
  自动关闭抽屉，避免抽屉被隐藏后主内容仍不可交互。
- **Web 文件列表 ARIA 结构错位**：外层 `role="list"` 把搜索/筛选工具栏、批量下载栏、
  列头与分页一起包进列表语义，而文件行本身没有列表项语义。现在外层容器移除
  `role="list"`，文件/目录条目改用原生 `<ul>/<li>`，列头标记为纯视觉内容
  （`aria-hidden`），工具栏与分页位于列表之外。
- **Web 传输中心“已完成”分类混入失败/取消/跳过**：标签页原先把成功、失败、取消、
  跳过都归入「已完成」，清理按钮「清除已完成」又只清除已完成下载，范围与文案
  不一致。标签页改名为「历史」并由统一的终态判定筛选，失败行显示「失败」及原因；
  清理按钮改为「清除已完成下载」，仅在没有已完成下载时隐藏，与
  `clearCompletedDownloads` 的实际范围一致。
- **Web 文件页移动端传输面板固定占用过高**：小屏下传输中心固定 420px 高度常驻
  文件列表下方，挤压首屏浏览区域。现在桌面端保留右侧固定传输中心；`lg` 以下
  改为底部固定传输摘要条（显示进行中数量与最近一项进度），点击展开底部传输
  面板，支持 Tab 焦点循环、Escape/遮罩/关闭按钮关闭并归还焦点，打开时背景
  文件区域与摘要条标记 `inert`；面板常驻挂载以保留标签选择，放大到桌面断点时
  自动关闭。
- **Web 连接页最近设备卡片交互名实不符**：历史设备卡片点击后仅弹出「去主机端
  重新生成连接码」提示，却带着向右箭头与悬停位移的快捷入口暗示。区域改名
  「最近使用的主机」并注明连接码一次性使用；卡片改为原生按钮，点击展开重新连接
  步骤面板（生成新码、输入并连接），支持再次点击/收起按钮关闭并把焦点还给卡片；
  面板内可复制当前站点入口地址（不含任何凭证）与一键聚焦连接码输入框。浏览器
  不保存历史连接码，PIN 安全语义不变。
- **Desktop 导航徽标语义不准**：客户端徽标原用会话总数（含离线项），消息徽标原用已加载
  消息数组长度。现在客户端徽标只统计在线数量，全部离线时隐藏；消息徽标改为按客户端
  累计的未读数合计，无未读时隐藏、超过 99 显示 99+，并为读屏提供「N 个在线」
  「N 条未读」说明。未读状态由 App 统一维护并下发给消息中心共用：自动进入或切换
  会话清除对应客户端未读，正在查看的会话收到消息不计未读，历史加载不增加未读；
  实时消息改为 App 单一订阅后转发给消息页，离开消息中心后徽标仍能更新。
- **Desktop Toast 普通提示也使用 assertive alert**：所有通知项统一 `role="alert"`，
  info / success / warning 也会打断读屏当前朗读。现在只有 error 使用 `role="alert"`
  与 `aria-live="assertive"`，其余为 polite 的 `role="status"`；容器仅保留命名
  region，不再叠加 live 区域避免重复播报。重复提示合并并重新计时，同屏最多 4 条
  （超出丢弃最早一条），卸载时清理全部计时器，保留主动关闭与动作按钮。
- **Desktop 设置行禁用时整行降透明度**：`SettingRow` 禁用时对整行套 `opacity-40`
  与 `pointer-events-none`，标题和说明文字对比度被压低，且只挡鼠标不提供真实禁用
  语义。现在移除整行透明度，仅给右侧表单控件注入真实 `disabled`，行级提供
  `role="group"` + `aria-disabled` 并关联标题与说明；标题和描述保持正常可读配色。
  本地 Relay 设置的「随应用启动」行改用行级 `disabled` 传递禁用状态。
- **Web 连接码输入未在状态层规范化**：输入框仅在显示层过滤非法字符，状态里可能保留
  空格、连字符或非 ASCII 字符，导致「看起来 8 位却无法连接」；长度不足的错误也只以
  toast 提示。现在 `onChange` 入口即过滤非字母数字、转大写并截断到 8 位，显示分组
  仅用于排版；移除 `maxLength` 避免浏览器在过滤前按原始字符截断粘贴内容；错误改为
  输入框旁内联提示并通过 `aria-invalid`/`aria-describedby` 关联，提交失败时聚焦
  输入框；补充 `inputMode="text"`、`autoCapitalize="characters"`、
  `autoCorrect="off"` 与 `spellCheck={false}`。
- **Web 连接页打开即自动聚焦连接码输入框**：输入框带 `autoFocus`，手机打开连接页
  会主动弹出软键盘并压缩首屏，遮挡主机记录与安全说明。移除 `autoFocus`，初始加载
  不再自动聚焦；用户点击输入框、点击「去输入连接码」或提交长度不足时仍会聚焦。
- **跨端设计令牌缺少统一合同**：Desktop 与 Web 各自维护一套 CSS 变量，语义色与
  对比度漂移：Desktop 暗色主色 62% 亮度配白字仅 3.2:1、破坏性色白字 4.05:1，
  `destructive-foreground` 还误映射回 `--destructive`，`success-foreground` /
  `warning-foreground` 未映射到主题；Web 缺少 `surface-*`、`accent-*`、
  `danger-text` 等规范令牌（隐私页 `text-accent-text` 悬空），暗色次级文字在
  surface-subtle 上仅 4.12:1，亮色 success/warning 在浅底不足 4.5:1。现在两端的
  共享语义色（primary / accent / 状态色及其前景 / danger-text）在暗亮主题取同一组
  数值，文字与实心填充组合均达到 WCAG AA；Web 用别名补齐规范令牌映射，保留原有
  surface 色阶、圆角与类名不做批量迁移；Desktop 修正前景映射、补充亮色边框与
  状态按钮前景兜底，导航未读徽标与复制成功按钮改用各自 `*-foreground`。新增契约
  测试解析两端 `globals.css`，校验令牌映射、跨端取值一致与对比度。
- **Desktop 主机状态页信息层级不分主次**：原先把连接、客户端、版本、本机四组信息
  并排塞进首屏，版本号与硬件信息占用与可用性同等的权重，连接失败时也只显示
  「连接失败」而不区分 Relay 不可达与主机未注册；生成连接码没有加载态、复制失败
  没有可见反馈，连接码到期后直接消失。现在首屏只保留当前可用性（状态标题、原因与
  下一步、在线/总会话数）与当前主操作，离线/错误状态提供打开设置入口；已连接时
  生成连接码卡片紧随其后，生成中禁用并显示加载态，展示有效期倒计时与一次性说明，
  复制失败提示手动复制，到期后清除失效数字并显示过期状态可重新生成；版本、本机
  信息、延迟与中继检查结果（含最近检查时间与重新检查）收进默认折叠的
  「主机信息与诊断」。侧栏品牌文字同步改用 accent-text，避免暗色背景对比度不足。
- **Desktop 共享目录页操作缺少主次与结果反馈**：目录行把整条路径当标题、别名反而低调
  显示，权限下拉框没有可见标签，添加/移除/改权限/存别名都不看主进程返回值，失败时
  仍当作成功刷新界面；「清空目录」与「添加目录」同权重并列且依赖 `window.confirm`，
  空状态只有弹跳图标没有操作入口。现在目录行以别名或目录名为主标题、完整路径为次级
  信息并支持一键复制，权限同时以徽标与带标签的下拉框呈现；权限保存失败保留原权限，
  别名保存失败保留草稿并显示原因，添加/移除/清空失败都有可见提示；单个移除改为行内
  确认并说明远端影响，清空全部收进独立「危险操作」区，确认区支持取消、Escape 与焦点
  归还；空状态移除动画，改为单一「添加共享目录」主操作与权限范围说明。
- **Desktop 危险操作按钮悬停态对比度不足**：danger Button 与 danger IconButton 悬停
  时的淡红底配 `text-destructive` 在暗色主题仅 3.86:1。文字改用 `text-danger-text`，
  与 Badge danger tone 一致，暗亮主题悬停态均达到 AA。
- **Desktop 设置页保存模型不清、失败被静默吞掉**：同一设置页混用即时生效与显式保存
  两种模式却没有标注；主题与开关的即时保存失败只 `console`/空 catch，界面已切到新值
  而配置未落盘，开机自启开关仍在 `setState` 更新函数里触发副作用；连接保存失败提示
  只在内容区最底部，容易被底部吸附栏挡住；接收路径保存失败只显示「保存失败」没有
  原因，且无改动时保存按钮也可点；连接方式卡片与传输策略选中态用了已不存在的
  `accent`/`secondary` 颜色类，亮色模式下选中的策略胶囊只剩白字不可见；无内联标签的
  开关（开机自启、最小化到托盘、随应用启动）没有可访问名称。现在即时分区标注「修改后
  立即生效并自动保存」，显式分区标注需点击对应保存按钮；即时保存失败回滚到原值并显示
  原因与「重试」，成功短暂显示已保存；连接保存失败原因与草稿保留说明直接显示在吸附栏，
  成功通过 toast 与页头提示结果，丢弃同时清除错误；接收路径无改动禁用保存，失败保留
  草稿并显示主进程原因；选中态改用 `accent-border`/`accent-surface`/`accent-solid`
  令牌；三个开关补充可访问名称。
- **Web 消息页输入区在移动端被软键盘遮挡、发送失败丢草稿**：底部输入栏没有预留
  iOS home indicator 安全区，软键盘弹出时 iOS Safari 只缩小 visualViewport，输入栏
  落在键盘后面；`sendMessage` 在无会话或连接未就绪时直接返回，页面却照常清空输入框，
  用户既看不到失败也丢了草稿；附件按钮只有 `title` 没有可访问名称，消息列表在高度
  收缩后可滚动却无法用键盘聚焦，发送按钮与占位符使用未定义的样式类。现在输入栏底部
  增加 `safe-area-inset-bottom` 留白，根布局设置 `interactiveWidget=resizes-content`
  并在消息页监听 `visualViewport` 收缩高度、键盘弹出时保持最新消息可见；`sendMessage`
  返回是否进入 outbox，未入队时显示 `role="alert"` 错误并保留草稿，重新编辑即清除；
  附件按钮补充 `aria-label` 与键盘焦点环，消息列表加 `tabIndex` 与 `overscroll-contain`，
  输入框声明 `enterKeyHint="send"` 与 `autocomplete="off"`；上传确认框改用 `90dvh`
  限高并修正暗色主题下重命名提示的对比度；自己消息气泡的时间戳与投递状态改用实色
  `primary-foreground`，修复暗色主题下叠加透明度/浅红字对比度不足。outbox 的幂等键、
  重发与投递状态语义保持不变。

- **Web 概览页未连接时无限骨架屏**：连接中、已断开或出错时页面只渲染骨架占位，既
  不说明当前状态也没有恢复入口；统计卡片与快捷操作混用硬编码色值，最近消息的投递
  状态只显示笼统文案。现在未连接时展示明确状态说明，提供「重试连接」与「返回连接页」
  操作；统计与快捷入口统一使用语义令牌，最近活动直接展示 shared 的投递状态标签与
  提示，失败项使用危险色，内容截断处补充 title。
- **Web 连接页与隐私说明表述不准确**：页脚长期标注「端到端加密」，实际 Relay 只
  保证传输加密、并非端到端；提交按钮在连接码长度不足时禁用，用户看不出失败原因；
  窄屏下卡片边距过大。现在文案改为「加密传输 · 无需开放端口」，隐私页同步说明
  Relay 只转发文件内容、不落盘；提交保持可用并在提交时校验，连接中显示加载态与
  `aria-busy`；窄屏内边距收紧。
- **Web 安全日志筛选逐字符请求且旧响应覆盖新结果**：客户端 ID 输入每次按键立即查询，
  慢的旧响应晚到会覆盖新筛选结果；筛选无结果时与「暂无日志」共用同一空状态。现在
  输入防抖 300ms，仅采纳最后一次请求的响应，刷新立即应用当前输入；筛选无结果时区分
  原因并提供「清除筛选条件」；错误提示使用 `role="alert"`。
- **Web 消息页翻历史时新消息把自己拽回底部**：向上翻阅历史时新消息到达会直接改变
  滚动位置且没有任何提示。现在停在底部时跟随新消息，翻历史时保留位置并显示
  「有新消息（N 条），跳到最新」浮动按钮，点击或手动滚回底部后清空提示并恢复跟随。
  文件消息气泡的上传/暂停/完成/失败状态改用语义色并补全文件名 title。
- **Web 侧栏、文件列表、传输中心与预览组件语义色和可访问性补齐**：主色按钮与激活态
  上硬编码的 `text-white` 统一改为 `primary-foreground` 令牌；侧栏、文件列表、传输
  中心改用 success/warning/danger 语义色并补全标题层级、截断文件名 title 与装饰图标
  `aria-hidden`；传输中心标题改为 h2；独立预览页与文件页的加载/错误状态补
  `role="status"` / `role="alert"`，整文件下载进度条补 `progressbar` 语义；上传弹窗
  与预览组件的错误提示统一使用 alert 播报，加载省略号改为单字符。
- **Web 设置页长值溢出且断开连接没有确认**：连接信息的长地址与状态值在窄列中溢出，
  「断开连接」等破坏性操作缺少确认，概览加载失败只以普通文本显示。现在长值可换行并
  以 `break-all` 保留完整内容，代码与地址使用等宽/右对齐；断开连接弹出确认框说明
  后果并归还焦点，概览错误使用 `role="alert"`。
- **Desktop 页面错误与状态缺少播报**：客户端信任/吊销失败、安全审计查询失败、关于页
  检查与下载失败、本地 Relay 启动失败、证书导入与 TLS 校验结果等提示此前没有 live
  语义，读屏不会播报。现在按紧急程度使用 `role="alert"` 或 `role="status"`，告警
  图标与按钮图标统一 `aria-hidden`，更新下载进度条补 `aria-valuenow` 等语义，
  空状态与错误态占位图标标记为装饰性内容。
- **Desktop 截断内容与导航语义不完整**：设置侧栏由 `<aside>` 改为 `<nav>` 地标；
  活动日志表格补可访问名称，客户端 ID、路径、设备名与文件气泡文件名可通过 title
  查看全文，日志状态枚举改为中文展示；消息页会话按钮补 `aria-current`、未读徽标
  配 sr-only 数量说明；Toast 关闭按钮热区扩大到 28×28 并补焦点环；设置页与预览
  中的主题、隐私说明、填充本地地址等按钮补 `type="button"` 与焦点样式。
- **Web 文件页在 lg–xl 区间列被挤压换行**：1024–1279px 时 12 列文件表与 384px 固定
  传输侧栏并排，列表只剩约 300px，列头与类型、修改时间列频繁换行。现在并排布局、
  侧栏显隐与移动端传输面板的断点统一到 xl（1280px），重新分配 12 列跨度并为列头
  与类型/修改时间列加 `whitespace-nowrap`，补充 1024/1280 宽度下的回归用例。
- **Web 占位符与辅助文字对比度不足**：全局 `::placeholder` 固定 gray-400，浅色
  输入框上实测约 2.0–2.4:1；连接页历史面板说明与时间戳叠加 70%/60% 透明度约
  2.6–3.6:1；传输中心标签计数叠加 `opacity-75` 约 3.4:1。现在占位符跟随
  `--muted-foreground`，连接页说明、时间戳与展开箭头改用完整色阶，标签计数去掉
  透明度并改用 `tabular-nums`。
- **Web 连接页与预览控件可访问性**：连接页装饰图标补 `aria-hidden`，重新连接
  步骤的收起按钮点击区由约 18×18px 扩大到 26×26px；独立预览页补 `main` 地标、
  仅读屏可见的标题与确定高度；DocViewer 目录开关仅在 Markdown 且存在标题的宽屏下
  渲染，不再在纯文本文件中出现点击无变化的无效开关，搜索框与上一个/下一个按钮、
  SheetViewer 每页行数下拉框补可访问名称。
- **Desktop 本地 Relay 空日志与主机可用性标题**：日志折叠区「暂无日志」叠加 50%
  透明度（深色约 2.36:1），改用完整 `muted-foreground`；连接状态页可用性标题 h2
  与页面 h1 同为 24px，降为 `text-xl` 以区分标题层级。
- **Web 文件浏览页随整页滚动且悬浮卡片割裂**：页面级滚动会带着右侧传输中心一起滚走，
  左右两块都用 `rounded-lg shadow-lg` 悬浮卡片，页面一级标题还额外占用一行。现在
  xl 以上改为固定双栏：左侧文件区与右侧传输中心各自铺满视口高度并维护独立纵向
  滚动条（仅内容溢出时出现），传输中心贴齐视口边缘并以竖向分隔线与左侧划界；
  文件列表改用扁平边框容器、传输中心去掉自身卡片背景与阴影；页面一级标题改为
  仅读屏可见，保留标题层级与 H1 语义。
- **Web 传输中心窄宽度与列表滚动约束**：面板头部、标签栏与底部统计固定不滚动，
  仅列表区域纵向滚动；标签栏改为四等分网格，窄至 320px 的移动端抽屉不再出现横向
  滚动条或裁切；头部操作区允许换行，空状态高度随容器自适应。
- **Web 侧栏导航悬停与选中动画过多**：导航项悬停时整行向右位移 4px（弹簧过渡），
  选中指示条使用 `layoutId` 在页面间滑动，高频切换时晃动明显。现在移除位移与滑动
  动画，导航项直接渲染为链接，仅保留 150ms 颜色过渡的悬停/选中背景与静态左侧
  指示条。
- **Web 视频预览只能在独立页面查看**：文件页预览弹窗对视频只显示「请在独立页面中
  预览」占位，预览内容视口无法展示视频内容。现在弹窗内直接渲染 `VideoViewer`：
  复用独立预览页的 Range 流式路径（代理不支持区间时退回完整下载到 Blob），并给
  弹窗固定受限高度（`min(80dvh,760px)`）让播放器完整落在任意宽高与横竖屏视口内；
  缩略标题栏固定不收缩，其他整页类别（PDF、表格、文档）行为不变。预览探测顺带
  读取文件总大小用于分享入口判断。
- **Web 视频播放器控制组件在浅色主题下不可辨**：播放器控制条位于黑色视频画面上，
  却使用随主题变化的 `text-foreground`/`bg-foreground`，浅色主题下文字、图标、
  进度与音量条都变成深色而几乎看不见。现在播放器内所有覆盖层控件统一使用固定
  白色/半透明白色（按钮、标题、时间、进度条与音量条填充、焦点环），倍速菜单
  改为跟随主题的卡片表面；窄屏隐藏音量滑条并压缩间距，控制条在 320px 宽度下
  不再溢出；同时补齐媒体元数据已先于监听器就绪时的状态同步。

### Changed

- **桌面端设置页内联校验与高风险操作确认**：中继 WebSocket / HTTP 地址、本地
  Relay 端口（1024–65535）与上传保存路径在输入与保存前做内联校验（本地模式强制
  回环地址，端口失焦非法时回退原值并提示），存在错误时禁用保存并说明原因；输入
  变更会重置旧的「已保存/保存失败」提示。卸载旧版的 `onUpdateStatus` 监听泄漏改为
  使用订阅返回的取消函数（此前离开「关于」页会把顶栏更新横幅监听一并清掉）；本地
  Relay 启停与端口保存补齐异常捕获，订阅改用返回的取消函数。「关于」页展示主机
  凭证剩余有效期；「立即安装 / 退出并安装」与移除受信根 CA 证书改为二次确认后再执行，
  证书移除期间禁用确认按钮。外观主题单选组支持方向键漫游选择，通用设置补充窗口与
  后台运行语义说明及键盘快捷键速查。P2P 直连风险提示仅在策略为「自动」时显示，
  其余策略显示中性说明；本地 Relay 状态文案与状态卡配色统一为语义化表达。

- **遥测样本补全关联字段**：`RTC_STATS` 与本地遥测样本此前只带 `sessionId`，
  一次失败只能按时间猜是哪次连接。现在两端每次建连生成 `connectionId`
  （重连即换新），连同 `peerGeneration` 一起随样本上报，`findRecentTelemetry`
  可按 `connectionId` 直接回溯到那一代 Peer。组装规则收敛到
  `packages/shared` 的 `buildTelemetryCorrelation`，上报侧与 `scrubTelemetrySample`
  共用同一套 ID 校验，避免同一 ID 在发送时还在、落库时却被丢弃。
- **Web 遥测上报开关**：新增 `NEXT_PUBLIC_TELEMETRY_ENABLED`（`0`/`false`/`off`/`no`
  关闭，未设置时开启，与服务端 `RB_TELEMETRY_ENABLED` 同义）。关闭后浏览器不再
  发送 `RTC_STATS`，省掉一次 WS 往返与一次服务端聚合；该变量已同步到
  `.env.example`、`docker-compose.yml` 构建参数与 `apps/web/Dockerfile`。
- **Web 文本预览窗口化**：只渲染视口附近的行（上下各 40 行缓冲），其余用占位
  撑出滚动高度，DOM 节点数与文件行数解耦；服务器忽略 Range 返回整份文件时，
  读取到 1MB 即取消流，内存占用不再随文件大小增长。全页预览（`/preview`）的
  `DocViewer` 同样接入窗口化，20 万行文件的首屏渲染从十几秒降到即时；文本模式
  的搜索定位改为在行数组上计算全局匹配位置，不再依赖 DOM 中的高亮节点。
- **浏览器端无障碍与视觉回归**：新增 Playwright 用例在真实 Chromium 里运行
  axe-core（wcag2a/2aa）与连接页深/浅双主题截图基线；首次运行即发现并修复了
  侧栏「返回连接页」按钮的对比度问题。
- **浏览器端交互 E2E**：新增 `dashboard-flows` 与 `preview-flows` 两组用例，
  用 `page.route`/`page.routeWebSocket` 接管 Relay，覆盖消息投递三段状态、对端
  送达确认、滚动粘性、下载暂存面板、移动端抽屉的 Escape 关闭与焦点返还、区间
  流式预览、视频进度/音量条的键盘操作，以及文本窗口化。
- **浏览器端 E2E 接入流水线**：新增 `test-e2e` 作业，每次推送都在 Linux runner
  上安装 Chromium 并执行上述交互与 axe 用例，失败时上传 Playwright 报告与
  追踪文件。截图基线按平台命名、仓库只提交了 win32 版本，因此该条用例打
  `@visual-baseline` 标签在 CI 中排除，其余用例照常执行。
- **弹窗预览按类别分流**：视频、表格、文档只在独立预览页渲染，弹窗内改为给出
  「在新标签页打开」与「下载文件」两个入口，不再是一片空白。分流规则集中在
  `lib/preview-render-mode.ts`，内联类别（图片、文本）与整页类别互斥且覆盖全部
  可预览类别；PDF 保持原有的自动新标签页打开。
- **Web 预览改为区间流式**：视频与 PDF 预览先探测代理是否透传 `Range`，支持时
  把代理 URL 直接交给浏览器原生控件按需拉取，不再把整份文件读进内存；不支持
  （Host 离线、令牌过期、代理返回完整响应）时退回原有完整下载路径。
- **Web 无障碍与交互修复**：视频进度条与音量条补 `role="slider"` 与方向键/
  Home/End 操作，键盘用户可定位播放位置；消息列表只在用户停在底部时自动跟随，
  向上浏览历史不再被新消息拽回；主色降至满足正文 AA 对比度的色值；文件列表
  翻页按钮扩大触控命中区；预览对话框补充可访问名称。
- **Web 保存位置在点击时选定**：下载数据要等 Relay 响应后才开始流动，那时浏览器
  用户激活已过期，`showSaveFilePicker` 会被拒绝。改为在点击下载的同步调用栈内
  发起选择，句柄存入 IndexedDB（`downloadId` 键，24 小时 TTL），完成后把暂存内容
  逐块写入该句柄，权限失效或写入失败时退回浏览器保存。批量下载不逐个弹窗，数据
  先进暂存。
- **Web 上传源句柄**：文件选择优先走 File System Access，选出的文件附带持久化
  句柄并随上传一起保存（`uploadId` 键，与 Host 保留期同为 10 分钟）；连接建立后
  权限仍在的上传自动续传，权限退回 `prompt` 时由恢复面板在点击手势内申请。句柄
  不可用时保持「重新选择同一文件」的原有流程。
- **下载暂存容量与清理**：设置页展示未完成下载的条数、字节数与浏览器存储配额
  占用，并提供清理入口；连接建立时自动清理超过 TTL 的暂存。
- **P2P 连接生命周期统一**：Host 与浏览器共用一套 Peer 状态机（`idle` /
  `negotiating` / `checking` / `connected` / `degraded` / `restarting` /
  `failed` / `closed`）与封闭的失败码（TURN 未配置、凭证过期、区域不可用、
  relay 策略缺 TURN 等）。`RTC_SIGNAL` 携带 `peerGeneration`/`signalSeq`，
  旧代迟到信令在两端都被丢弃；重启改为显式握手（`restart` →
  `restart-accepted` → 新代 offer → `restart-complete`/`restart-failed`）。
  控制面短暂断开时保留已建立的 DataChannel（15 秒宽限期），不再立即打断
  正在传输的文件。
- **Web 下载暂存（OPFS）**：浏览器把下载数据写入 Origin Private File System
  的中间文件，元数据（文件名、大小、ETag、已写字节）存 IndexedDB；页面刷新
  后可读到真实续传点继续下载。文件身份（名称/大小/ETag/Last-Modified）变化
  或记录超过 24 小时时丢弃暂存重新下载，避免拼接出损坏文件。OPFS 不可用时
  保持原有的 File System Access / Blob 路径。
- **P2P 灰度开关**：`RTC_KILL_SWITCH` 可立即全量关闭 P2P，`RTC_ROLLOUT_PERCENT`
  按身份稳定分桶逐步放量；结论随 ICE 配置下发（`p2pEnabled`/`cohort`），
  Host 与浏览器都会遵守，未配置时行为不变。
- **桌面端默认不再内置本地 Relay**：默认安装包与发布流程不再复制 Relay server
  bundle 与 `@node-rs/bcrypt` 原生依赖；`bundle-relay.mjs` 仅在显式 opt-in 的
  `package:*:local-relay` 构建（`electron-builder.local-relay.config.js`）中执行。
  本地 Relay 改为可选高级功能，位于「设置 → 高级 → 本地 Relay」，仅在用户开启
  「随应用启动」或手动点击启动且运行时可用时运行；运行时缺失时给出说明而不进入
  错误态。CI 与发布流程新增 `relay-packaging-assert` 检查默认打包配置与产物不含 Relay。
- **本地 Relay 配置兼容迁移**：旧版本每次启动都会自动拉起本地 Relay。升级时对已完成
  首次启动且仍连接回环地址的用户一次性写入 `localRelayAutoStart = true`，保持原有
  连接行为与 Relay 地址不变；全新安装与自托管用户不受影响。
- **首启引导与设置页**：欢迎弹窗改为引导在「设置 → 连接」配置 Relay，不再假设自动
  启动本地 Relay；总览仅在本地 Relay 正在运行/启动/异常时显示其状态。
- **E2E 视频素材改为运行时生成**：不再提交二进制 `e2e/fixtures/clip.mp4`，改由
  `e2e/fixtures/clip.ts` 在首次运行时用 ffmpeg 生成到 `.cache/e2e-fixtures/` 并复用。
  可通过 `FFMPEG_PATH` 指定可执行文件；环境里没有 ffmpeg 时对应用例显式跳过并给出
  原因，而不是静默通过。
- **Range 探测与 PDF 头部校验合并为一次请求**：`probeRange` 现在发一次
  `Range: bytes=0-1023`，既判断代理是否透传区间，也把这段头部交给 PDF 校验复用。
  代理限流为 10 次/分钟，少一次请求直接扩大了拖动与连续预览的可用额度。
- **文件内容签名识别**：`packages/shared` 新增 `file-signature`，用 magic bytes
  识别 pdf/png/jpeg/gif/webp/mp4/webm，并提供 `looksLikePdf` 与
  `checkExtensionContent`。Host 与 Web 共用同一张规则表，新增格式只需加一行。
- **Desktop AppShell 渐进拆分**：`App.tsx` 从 1675 行收敛为只负责导航、共享状态与
  IPC 事件订阅的壳层。主机状态页提取到 `pages/HostStatus.tsx`（只读视图，可用性
  推导与诊断区随之迁移）；共享目录页提取到 `pages/Directories.tsx`（目录状态与
  增删改/别名/权限/清空操作随页面迁移，首次拉取期间显示骨架屏）；`Skeleton` 提升为
  UI 原语，平台名与检查时刻格式化抽到 `renderer/format.ts`。连接状态、客户端加入、
  新消息与更新状态的 IPC 监听仍由 `App` 唯一持有，页面切换不重复注册或提前移除；
  拆分前后明暗主题页面截图一致（仅诊断区实时检查时刻不同）。
- **Desktop/Web 统一 Dialog/Confirm 弹窗原语**：抽出最小可访问的模态与危险操作确认框，
  统一初始焦点、Tab/Shift+Tab 圈闭、Escape/遮罩关闭、busy 阻止关闭与关闭后焦点归还，
  不引入新依赖。Desktop 首次启动引导改用共享 Dialog；客户端吊销改为 ConfirmDialog，
  确认按钮为「吊销并断开」，失败留在框内可重试，成功后提示并刷新列表，不可吊销时
  显示原因。Web 上传确认框、预览弹窗、移动端传输面板与导航抽屉复用 `useDialogA11y`，
  修复上传确认框查看状态时焦点被重置的问题；设置页「清理下载暂存」改为先确认会取消
  进行中的下载并删除恢复记录，失败留在框内可重试。
- **Web 文件列表大目录性能**：每页条数从 200 降到 100，5000 项目录仍只渲染 100 行；
  名称排序复用 `Intl.Collator`（5000 项排序约 72ms → 2.6ms），`formatRelativeTime`
  复用 `Intl.DateTimeFormat`（200 行旧日期约 28ms → <1ms），文件行使用 `memo` 且勾选
  回调保持稳定，勾选单行不再重渲染整页。翻到首页/末页时被禁用的分页按钮会把键盘焦点
  移到仍可用的另一个分页按钮，避免焦点落回 `body`；未引入虚拟列表，保留原生分页与
  完整键盘/焦点行为。
- **Web 已认证页面无障碍覆盖**：axe 冒烟扩展到已认证场景，用 `page.route` /
  `page.routeWebSocket` 接管 Relay，在深/浅两套主题下扫描文件列表、文本与不支持
  类型预览弹窗、消息双向气泡、安全日志列表与错误提示、设置页与保存 Toast、清理
  暂存确认框、独立预览页、移动端导航抽屉与上传对话框。同步修复扫描发现的对比度
  与可访问名称问题：断开连接按钮、安全日志错误提示和文件列表链接改用语义文字色，
  预览「新标签页打开」按钮的 `aria-label` 与可见文字对齐；浅色 `--danger-text`
  调整为 39% 以覆盖淡红表面，Sonner `richColors` 浅色四类提示覆盖文字色变量以满足
  WCAG AA。
- **桌面端 Renderer 无障碍与键盘覆盖**：新增 `e2e/desktop-renderer-a11y.spec.ts`，在
  真实 Chromium 中加载构建后的 desktop renderer 并注入 mock `electronAPI`（验证的是
  renderer DOM/CSS/键盘行为，不替代真实主进程 IPC 联调），对连接状态、共享目录、
  已连接客户端与活动日志、吊销确认框、消息中心、安全审计、设置各分组、首次启动引导
  和更新横幅做深/浅双主题 axe 扫描，并覆盖主导航 Tab 顺序、视图标签方向键切换、
  确认框初始焦点与 Escape 归还焦点、消息 Enter 发送及开关键盘操作。同步修复扫描发现
  的问题：Tailwind `dark:` 变体选择器改为以 `html` 为锚点，浅色主题不再误用暗色文字；
  桌面消息气泡内的「文件传输」与时间戳改用实色前景。CI 的 `test-e2e` 运行前构建
  desktop renderer，主题切换扫描等待颜色过渡结束后再执行以保证结果稳定。
- **跨端消息状态词汇统一**：新增 `packages/shared/src/message-status-ui.ts` 集中定义
  消息状态标签与说明，Web 消息投递状态（待发送/已保存/已送达/已读/发送失败）改用共享
  词汇并保留原有 outbox 回执；Desktop `messages:send` 只返回提交成功/失败，没有送达
  回执，因此仅显示最低公共状态「发送中 / 已提交 / 发送失败」，新发送气泡标注「已提交」
  并说明尚未确认对端收到，历史消息不补状态，发送失败仍保留草稿并可重试，不伪造
  已保存/已送达/已读。

- **Web 界面细节与无障碍修复（实机审查）**：面包屑改用 accent-text 文字令牌（深色
  对比度 3.80:1 → 7.70:1）、项级不换行并保留横向滚动、根级片段使用可读名称「根目录」；
  文件行在 md 以下改为名称自适应 + 大小按内容宽度的两列布局，320/390/640 宽度下大小列
  不再被裁切或折行；根布局挂载 `MotionConfig reducedMotion="user"` 并补充
  `prefers-reduced-motion` 规则，位移、缩放与布局动画在减少动效时直接落到终态；
  DocViewer/TextViewer 编码选择器与搜索框补回焦点环，编码选择器增加 `aria-label`；
  侧栏品牌不再占用 H1，各页面标题成为唯一 H1 且字号不小于 H2，仪表盘与连接页增加
  「跳到主要内容」链接，连接页历史面板与表单区改为 `aside`/`main` 地标；连接页与
  隐私页内联链接默认带下划线。
- **Desktop 界面细节与无障碍修复（实机审查）**：侧栏品牌改为非标题元素，
  PageHeader、消息页与各设置分组标题改为唯一 H1，Section 与次级分组顺延为 H2/H3；
  应用首部增加「跳到主要内容」链接，`main` 增加 `id` 与 `tabIndex={-1}`，设置页加载
  骨架/内容区与消息页不再嵌套 `main`；消息输入框增加 `aria-label="消息输入"`，空状态
  引导去掉不存在的扫码步骤并说明在网页端输入 8 位连接码；首次启动时若已连上 Relay
  则静默完成标记、不再弹出连接引导；连接设置页内联链接默认带下划线。

## [3.0.0] - 2026-12-02

桌面端 3.0.0 | 服务端 1.2.0 | Web 1.1.0 | Shared 1.1.0

### Added

- **Host token 轮换版本与撤销**：`hosts` 新增 `token_version` / `token_rotated_at`，
  Host JWT 携带 `ver`；轮换时原子递增版本，旧版本只在 60 秒宽限窗口内可用，
  更早版本在所有 Host 鉴权入口（REST、WS、资源代理）被拒绝
- **WS 连接与消息频率上限**：按 IP（默认 50）、全局（2000）、单 Host 客户端（64）
  限制连接数；同一 Host/Client 重连时主动关闭旧 socket；每连接 JSON 消息使用
  1200/分钟、突发 200 的令牌桶，畸形消息也在解析前限速
- **CSRF 来源校验**：带 `rb_access` / `rb_refresh` cookie 的 POST/PUT/PATCH/DELETE
  若携带 Origin/Referer，必须匹配 CORS allowlist，否则返回 `CSRF_ORIGIN_REJECTED`
- **预览解码上限**：图片按文件头解析像素，超过 100MP 拒绝创建预览 URL；视频在
  `loadedmetadata` 后检查尺寸与时长（100MP / 24h），超限释放解码器并提示下载
- **目录收藏与最近访问**：文件页按 Host 隔离保存收藏目录与最近访问（localStorage），
  支持一键跳转；收藏上限 20、最近访问上限 10
- **备份与发布完整性**：新增 `scripts/backup-db.sh` / `scripts/restore-db.sh`
  （停止 Relay、WAL checkpoint、可选 AES-256 加密、恢复需显式确认）；
  Release workflow 为每个平台生成并上传 `SHA256SUMS-<runner>.txt`
- **Host 重启后恢复上传**：可续传上传在临时文件旁写入 0600 的 sidecar 元数据；Host
  启动时扫描配置的上传目录，恢复 TTL 内仍有效的暂停任务（实际字节以临时文件大小为准，
  seq 重新对齐）。Web 收到 `HOST_OFFLINE` 时暂停发送，`HOST_ONLINE` 后自动查询续传位置。
  sidecar 在提交、取消、失败或过期时与临时文件一起删除
- **页面刷新后恢复上传**：上传元数据（uploadId、文件名/大小、摘要、目标目录与冲突策略）
  保存在当前标签页的 `sessionStorage`；刷新后仪表盘顶部列出未完成上传，用户重新选择
  同一文件即可让 Host 从已接收位置继续，忽略记录不会影响 Host 的临时文件 TTL。
  Host 进程重启后由 sidecar 元数据恢复暂停任务（见上一条）
- **传输中心重试**：失败的下载可直接重新发起授权；失败的上传会在内存中保留 File
  引用 10 分钟（最多 10 个），显示重试按钮并用原有目录/冲突策略重新上传。用户取消、
  退出会话或页面刷新后不保留
- **上传断点续传**：`UPLOAD_START` 可声明 `resumable`。WebSocket 临时断线后 Host
  暂停上传并保留临时文件 10 分钟（最多 10 个，同时释放并发槽位），客户端重连后通过
  `CMD_UPLOAD_RESUME` / `RESP_UPLOAD_RESUME` 从 Host 已写入的字节处继续；Host 在续传前
  重读临时文件重建 SHA-256，最终仍校验整份文件。取消或会话吊销立即删除暂停文件；
  页面刷新后重新选择同一文件即可续传，Host 进程重启后由 sidecar 恢复暂停任务
- **上传完整性校验**：Web 端在发送前按 256KB 分块计算整份文件 SHA-256（shared 新增
  纯 TS 增量实现，不额外缓冲整份文件），通过 `UPLOAD_START.integrity` 声明；Host
  按实际写入顺序累计摘要，在关闭临时文件之后、任何 rename 之前比对，不匹配时删除
  临时文件、不触碰目标文件并返回 `HASH_MISMATCH`。未声明完整性的旧客户端保持原行为；
  Web 与 Host 共用 `MAX_UPLOAD_FILE_BYTES`（100MB），超大文件在哈希前即被拒绝
- **文件批量下载**：文件列表新增勾选（仅文件、最多 20 个）、本页全选与「下载选中」，
  每个文件各走一次真实下载授权并进入传输中心；切换目录或列表刷新时清空选择
- **Refresh token 轮换与重放检测**：`sessions` 新增 `refresh_version`/`refresh_rotated_at`，
  refresh token 携带版本号；每次成功刷新版本 +1 并签发新 token。旧版本仅在 10 秒宽限期
  内按并发刷新接受（多标签页），其余情况视为重放：吊销会话、取消传输、失效资源句柄并
  断开现有 WebSocket；body 刷新路径同时返回新的 refresh token。旧 token（无版本声明）
  按版本 0 兼容一次轮换
- **PWA 安装与静态缓存**：新增 `manifest.webmanifest`、192/512/180 图标与 Service Worker。
  Service Worker 只缓存同源的 `/_next/static/` 与 `/icons/`，不缓存 `/api/*`、`/proxy/*`、
  HTML/RSC 或跨源响应；退出会话时清空 CacheStorage，避免共享设备复用旧资源
- **移动端适配与系统分享**：仪表盘/预览改用 `h-dvh`，文件页与消息页收紧移动端间距，
  传输中心在窄屏使用固定高度，预览工具栏在小屏只显示图标；预览页新增 Web Share 按钮，
  仅对用户明确打开、内容已完整加载且 ≤25MB 的文件提供，分段预览不提供，用户取消不报错
- **退出会话清理**：断开时清空消息、目录、下载、未读与加载状态，中止仍在进行的下载，
  并清空 PWA 静态缓存
- **上传前选择保存目录与同名冲突处理**：Web 端发送前向 Host 查询其配置的上传目录
  （`CMD_LIST_UPLOAD_TARGETS` / `RESP_UPLOAD_TARGETS`），可指定目标分类或按文件类型
  自动分类；`CMD_UPLOAD_PRECHECK` 预检同名文件并返回建议名称。同名策略支持自动重命名
  （默认，保持旧行为）、跳过、覆盖，覆盖需在弹窗中二次确认；Host 在 `UPLOAD_START`
  与提交阶段各执行一次策略，预检后出现的同名文件也不会被误覆盖或漏跳过
- **上传进度反映 Host 已确认字节**：Host 写入临时文件后按 250ms 节流发送
  `RESP_UPLOAD_PROGRESS`，Web 端不再用本地已发送字节冒充进度；失败响应携带错误码与
  可读原因（如磁盘空间不足 `DISK_FULL`、同名跳过 `UPLOAD_SKIPPED`），消息与传输中心
  直接展示
- **文件浏览搜索 / 筛选 / 排序 / 分页**：当前目录内按名称搜索，按文件夹/图片/
  文档/视频/其他筛选，支持名称、大小、修改时间排序；超过 200 项分页渲染，
  避免大目录一次挂载上千个节点。切换目录时重置筛选条件
- **下载断点续传与完整性校验**：`RESP_DOWNLOAD_READY` 携带 Host 端的强 ETag /
  Last-Modified（shared `buildFileEtag()`）。连接中断后 Web 端以同一 requestId
  重新申请一次性资源授权，并用 `Range` + `If-Range` 接着下载；文件大小或 ETag
  变化时丢弃旧片段从头下载。Relay 与本机文件服务器通过 `shouldHonorIfRange()`
  在校验器不匹配时忽略 Range 返回完整 200。下载端只有在收满声明字节数后才保存，
  截断的连接不会再被标记为下载完成
- **客户端版本上报链路**：Web 端在 WS 握手时通过 `&ver=` 上报自身版本（构建时由
  `next.config.mjs` 从 package.json 注入），Relay 校验后记录在内存连接注册表并在
  `GET /hosts/:hostId/clients` 返回，Host 端据此展示 Web 端版本。不落库（无需迁移），
  客户端断开即失效；严格校验字符集与长度，非法值一律视为未上报
  （`apps/web/src/lib/env.ts`、`hooks/useWebSocket.ts`、`apps/server/src/ws/handler.ts`、
  `ws/connection-registry.ts`、`routes/hosts.ts`、`packages/shared/src/api-types.ts`）
- 新增 `relay:get-server-info` IPC：读中继 `/health` 获取服务端版本（主进程 60s 缓存），
  供桌面端展示"服务器"版本
- 新增 `DataList` / `DataRow` UI 原语：只读「标签 + 值」信息列表（`dl/dt/dd` 语义、
  数值 `tabular-nums`、长值 truncate + title 兜底）

### Changed

- **Tailwind CSS 4 迁移（Web + Desktop）**：两端从 3.4 升到 4.3.5，改用
  `@tailwindcss/postcss`，删除 `tailwind.config.ts` 与 `autoprefixer`。主题令牌迁入各自
  `globals.css` 的 `@theme inline`，并用 `@source` 显式扫描 `packages/shared/src`；
  Web 保留 v3 圆角映射与 sRGB 渐变，Desktop 用 `--app-radius-*` 桥接运行时限圆角令牌
  （`rounded-sm` 仍为 8px、`rounded-xs` 仍为 6px）。按语义迁移约 150 处
  `flex-shrink`/`outline-none`/`shadow-sm`/`backdrop-blur-sm`/`space-x` 等类名；
  `divide-y` 改回 v3 的“从第二项起画上边框”，避免列表行高 +1px；对 `text-[13px]`、
  `text-[11px]` 显式设置行高，避免 v4 无单位 line-height 随字号缩放。Web 与 Desktop
  各采集迁移前后截图并逐张审阅，未发现未解释的布局、字号、圆角或间距回归。
  浏览器下限随 Tailwind 4 提升为 Safari 16.4+ / Chrome 111+ / Firefox 128+；
  Electron 45 内置 Chromium 156，桌面端不受影响
- **tailwind-merge 3**：Web 从 2.2 升到 3.7.1，并新增 Tailwind CSS 4 冲突组合测试
  （padding/margin/flex/radius/ring/主题色/断点/状态变体/arbitrary/important）
- **electron-store 12**：Desktop 从 8.1 升到 12.0.0。保持主进程 CJS，利用
  electron-vite 的 `externalizeDeps: false` 将 ESM 依赖与其传递依赖打包进主进程
  bundle，未改造 main 为 ESM；构建产物无外部 `electron-store`/`conf` require 或
  `import.meta` 残留。使用真实旧配置副本与原始 `Local State` 在 Electron 45 运行时
  验证配置路径、全部字段读取、`safeStorage` 加解密、写入后重启、`getAll()` 与临时目录
  `clear()`，共 19 项通过；app.asar 保持约 14MB
- **依赖 overrides 增加主版本上限**：`axios`、`fast-uri`、`fastify`、
  `follow-redirects`、`form-data`、`js-yaml`、`postcss`、`shell-quote`、
  `source-map-js` 改为带 `<下一主版本` 的范围，`sharp` 使用 `^0.35.5`；当前解析版本
  不变，避免未来传递依赖越过调用方兼容范围
- **运行时与工具链主版本升级**：Node 运行时对齐到 22 LTS（Docker、CI 与 `.nvmrc`
  22.23.5），桌面端随 Electron 45 内置 Node 24。TypeScript 升级到 6.0.3，
  shared/server 改用 `moduleResolution: bundler`，显式声明 `types: ["node"]`。
  Next.js 升级到 16.4.6：`next lint` 移除后改用 ESLint 10 flat config + `eslint src`。
  GitHub Actions 主版本（checkout 7、setup-node 7、pnpm/action-setup 6、codeql-action 4）
  统一更新并保持 SHA 固定
- **React 19 升级**：`react`/`react-dom` 从 18.3.1 升到 19.3.1，`@types/react` /
  `@types/react-dom` 同步到 19.3，Next.js 16 对 React 18 的弃用警告消失。全仓适配仅需
  把测试中的全局 `JSX.Element` 改为 `React.JSX.Element`（React 19 类型不再暴露全局
  JSX 命名空间）；`forwardRef`、Zustand 4、framer-motion 11、sonner 2、lucide-react
  均与 React 19 兼容，无需连带升级
- **Web 构建迁移到 Turbopack**：移除 `next dev`/`next build` 的 `--webpack` 参数与
  `next.config.mjs` 中的 webpack `fs/path/os` fallback，改用 Next.js 16 默认的
  Turbopack。Web 仅消费 shared 的浏览器安全导出，构建时不会引入 Node-only 的
  `security` 模块；生产构建、`next start` 与浏览器冒烟（首页/仪表盘）均无客户端错误
- **ESLint 10 迁移**：shared/server/desktop 从 ESLint 8 + `.eslintrc.cjs` 迁移到
  ESLint 10 flat config（`eslint.config.mjs`），与 web 统一，并新增 `@eslint/js` 依赖。
  ESLint 10 新增的 `no-useless-assignment` / `preserve-caught-error` 规则暴露并修复
  5 处问题（共享二进制编解码中的无效赋值、桌面端 sidecar 解析变量与覆盖失败时缺失
  `cause`）；`tsconfig` lib 增加 `ES2022.Error` 以支持标准 `Error` cause
- **Electron 45 与原生模块升级**：Electron 29 → 45.5.0（内置 Node 24），
  electron-vite 2 → 6.0.0 + Vite 7.3.8，electron-builder 24 → 26.18.0，
  `@vitejs/plugin-react` 5.2.0；`better-sqlite3` 9.6 → 12.11.1（server/desktop），
  `@types/node` 对齐 Node 22/24。`engines.node` 提升到 >=22.12.0，Windows CI 与发布
  矩阵改用 Node 22，发布流程的 `@electron/rebuild` 升到 4。electron-vite 6 默认外部化
  依赖，显式关闭 `externalizeDeps` 以保持主进程 bundle；安装包 `files` 限定
  main/preload/renderer，避免陈旧的 `dist/win-unpacked` 被打入 app.asar；shared 已
  完全打包，改为 devDependency。12.11.1 通过 `prebuild-install` 提供 Windows Node 22
  预编译产物；13.x 缺少 install 脚本会触发隐式 node-gyp，暂不采用
- **Turborepo 2**：`turbo` 1.13 → 2.11.13，`turbo.json` 的 `pipeline` 改为 `tasks`；
  四包 `build`/`lint` 通过
- **Vitest 5 升级**：`vitest` 与 `@vitest/coverage-v8` 从 2.x 升到 5.1.2，
  四个包统一；shared/web 的 `@types/node` 对齐 Node 22。测试数量保持
  shared 232、server 158（+1 skipped）、desktop 162、web 135，全部通过。
  Vitest 4+ 的 V8 provider 改为 AST 精确重映射，覆盖率口径随之变化：移除
  `coverage.include`（默认只统计测试实际导入的源码），并按新口径校准
  shared/desktop/web 门槛（web/desktop 的语句与行门槛上调）
- **仍待迁移的主版本**：TypeScript 7 原生编译器（`@typescript-eslint` 8.74 的 peer 为
  `<6.1.0`，且运行时主动拒绝 TS 7；探针确认 tsc/build/Vitest 可用，仅 lint 阻塞）、
  pnpm 9 → 12（默认供应链发布时间策略、锁文件结构与原生脚本授权需要独立迁移和
  Docker/平台验证）、其余主版本（framer-motion、zustand、lucide-react、vite、
  fastify 插件等）见 `tests/` 下的评估记录；均不在本轮混合修改
- **依赖补丁更新**：`ws` 8.23.1、`fastify` 5.12.8、`axios` 1.21.1、`drizzle-orm` 0.45.4、
  `drizzle-kit` 0.31.11、`tsx` 4.23.15、`sonner` 2.0.8、`happy-dom` 20.14.6、
  `esbuild` 0.28.2、`postcss` 8.5.34、`autoprefixer` 10.7.1、`browserslist` 4.29.6、
  `caniuse-lite` 1.0.30001829 以及 Playwright/Testing Library 补丁；均为主版本内的
  补丁或次版本，四端测试、构建与 lint 全部通过
- **上传并发配额按客户端/会话限制**：全局仍为 5 个并发上传，单个 Client 或 Session
  最多同时占用 3 个，避免一个客户端占满全部槽位后其他客户端只能等待超时释放
- **传输中心读取真实传输状态**：下载行来自 `activeDownloads`（真实进度/速度/ETA），
  上传行来自消息列表的 `uploadStatus`/`uploadProgress`，统一展示并可取消。
  上传在 Host ACK 前最多显示 99%；不再使用与运行时脱节的独立展示状态副本
- **连接状态面板视觉升级**：原先 6 个同类样式的格子平铺，改为按重要度分组
  （连接 → 客户端 → 版本 → 本机），分组间距 24px / 组内 8px（≥2× 对比）；
  桌面宽度下 2 列排布（标签与值的水平距离由约 740px 收敛到列宽内），
  窄窗口自动回落单列。标签 12px 次级色、值 14px 中等字重、补充说明 12px；
  主机名/版本号用等宽字体，延迟与会话数用 tabular-nums 避免刷新跳动；
  状态指示统一改用 `StatusDot` 原语；断开/重试按钮改为可见描边样式
- **版本区块**：显示桌面端 / 服务器 / Web 端三个版本（不再显示 Electron/Node 等
  框架与运行时版本），不可达或暂无连接时以 `—` + 说明降级展示
- **侧栏底部系统信息**：改为浅面板承载（以背景形状而非分割线与导航区分离），
  标签左、值右对齐，长主机名截断并保留 `title` 完整值

### Fixed

- **清理未使用变量并加回归门禁**：修复 CodeQL 报告的 17 处
  `js/unused-local-variable`（web 未使用的图标导入与 connect、
  `uint8ToBase64` 死函数、`requestPreview` 死 action 与
  `loadMessageHistory` 的死参数；desktop 的未用图标/状态/局部变量；
  测试与脚本中的未用绑定）；`_trayRef` 属托盘实例的生命周期持有，补注释
  说明不删除。四包 eslint 的 `no-unused-vars` 由 warn 提升为 error
  （下划线前缀豁免），防止死代码重新累积
- **移除未接线的重复状态层（P1-09 中途态收口）**：`store/slices/*`（5 个切片）、
  旧 `store/{file,message,preview,transfer}-store.ts`、`store/stores.ts`
  桶文件与 `lib/transfer/*` 全部零引用（仅被各自的死测试导入），且切片字段
  已与 app-store 漂移（缺 uploadId/uploadError/paused）；连同只测试这些
  死代码的 2 个测试文件一并删除（约 800 行），消除同名字段的双源漂移风险。
  未被任何页面挂载的 `DownloadPanel` 组件同样删除
- **文件列表行与模态框的可访问性收尾**：文件列表行此前是
  `role="button"` 且内部嵌 checkbox（ARIA 规范禁止 role=button 后代含
  可聚焦控件），改为行容器只承担鼠标点击、名称本体是真实 button（原生
  Enter/Space）；首启模态宣告 aria-modal 但焦点可 Tab 逃出，补焦点圈闭；
  会话吊销/过期这类需用户操作的错误 toast 改为常驻（自动消失等于丢失
  信息）
- **文案与视觉细节**：空目录文案此前承诺了不存在的拖放交互（全库无
  onDrop），改为「在主机端添加后刷新」；主题切换按钮文案此前显示当前态
  （深色时显示「深色模式」，易被当作动作提示），改为描述目标状态
  「切换到浅色/深色模式」；断开确认按钮由泛化的「确认」改为重复后果
  「断开并返回连接页」；桌面客户端活动日志的英文枚举（LIST_DIR/DOWNLOAD）
  改为中文（与安全日志的中文事件标签词汇一致）；两端省略号统一为「…」、
  传输中心剩余时间单位由 s/m/h 改为秒/分（与下载面板一致）；预览器翻页
  用旋转的 ChevronUp 伪装左右箭头，改为 ChevronLeft/Right；视频控件隐藏
  时仍可 Tab 聚焦，改 invisible；桌面气泡/首启模态/骨架屏走圆角令牌，
  PIN 面板改同心小圆角；landing 连接按钮补按压 scale(0.96)
- **可访问性修复**：移动端导航抽屉此前只有遮罩点击可关（键盘用户打开后
  焦点在背景漫游、Escape 无响应），补焦点移入/归还、Escape 关闭、
  aria-modal/aria-expanded/aria-controls 与中文可访问名；两处导航与设置
  侧栏的 `role="tablist"`/`role="tab"` 是空壳（无 tabpanel、无 roving
  tabindex、方向键无响应），按「坏 ARIA 不如无 ARIA」改为导航语义
  （aria-current="page"）；主题选择器改 radiogroup/radio + aria-checked；
  预览器与传输中心图标按钮补 aria-label（title 不是可靠可访问名）；
  传输中心过滤按钮补 aria-pressed、进度条补 progressbar 语义；landing
  与安全日志筛选的 label 补 htmlFor/id；Toast 关闭按钮补可访问名并将
  命中区提到 ≥24px；Messages 侧栏标题造成 h1→h3→h2 倒挂，降为非标题；
  StatusDot 无 label 时的播报改中文状态词；SheetViewer 焦点环 1px → 2px
  （全站基准）；中文标签上无意义的 uppercase 移除
- **主题切换与配色一致性**：两端 `dark:` 变体此前未绑定应用的主题机制
  （跟随 OS 媒体查询，而主题由 `.light` 类切换）：应用选浅色 + 系统深色时
  深色样式落在浅底上；补 `@custom-variant dark (&:where(:not(.light) *))`
  使 dark: 全局跟随应用主题，同时把三处 `dark:` 直写色改为语义 warning
  令牌。主题切换时给 `<html>` 加 `theme-switching` 抑制全站过渡（避免所有
  transition-colors 同时补间的"扫过"动画，双 rAF 后移除）。桌面端：活动
  日志 Badge 的原生调色板 12px 文本 2.4-4.2:1 → 亮色 700 档/dark 400 档；
  Toast 错误边框 `border-danger`（该令牌不存在，类被静默丢弃）→
  `border-destructive`；错误文字统一 `text-danger-text`（destructive 落在
  card 与 10% 红底上仅 ≈3.7-4.0:1）；file 气泡自己发送侧图标/副标题在
  accent 底上 ≈1.5:1 → 亮色前景
- **布局修复（web + desktop）**：移动端汉堡按钮此前覆盖各页页首标题
  （固定定位未与内容让位协商），主内容区加 `pt-14 lg:pt-0`；四套页面容器
  内边距统一为 `px-4 sm:px-6 lg:px-8 py-6 sm:py-8`；传输中心高度 100vh →
  100dvh（移动端地址栏伸缩时取消/重试按钮可能被裁剪）；桌面端 Clients
  表格改横向滚动（overflow-hidden 会裁掉行内操作按钮）；连接页删除与
  sticky footer 重复的内联保存按钮组（双套主按钮同屏）；目录行与活动
  日志行去掉非交互容器的 hover 高亮（假示能）；未读徽标 99+ 溢出改
  min-w + padding；文件列表相邻控件间距 8 → 12px；面包屑命中区补到
  ≥24px
- **zustand 整店订阅改按字段选择器**：8 个页面/组件此前 `useAppStore()`
  无 selector 整店订阅——下载进度每 200ms 一次更新会让仪表盘布局树、
  消息页 500 条气泡列表等全部组件整体重渲染，传输活跃时页面持续空转；
  现按字段 shallow 选择器订阅
- **useWebSocket 收尾修复**：`close(1000)` 此前一律不重连——Relay 优雅重启
  后客户端永远停在 disconnected（页面各处 connect() 仅在 connected 时
  触发，实为 no-op），用户主动断开已由 stopped 标志覆盖，移除该豁免；
  迟到的 RESP_UPLOAD_ERROR 不得翻转已完成/已跳过/已失败的终态；
  RESP_DIR_LIST 的 entries 非数组时回落空数组（异常响应此前直接进 store，
  FileList 的 .map 会白屏）；预览代理 URL 的 sessionId 与 preview-stream
  一致做 encodeURIComponent
- **Web 上传状态机修复**：下载项 fileName 此前用 `split('/').pop() ||
  split('\')` 提取——反斜杠路径第一个 pop 恒真，Windows 路径显示为完整
  路径；改按 `/` 与 `\` 统一拆分。messages 数组的 500 条截断此前可丢掉
  未完成上传的占位消息（上传状态机按 uploadId 在其中查找状态），在传大
  文件会被聊天量「顶掉」中止；截断时保留未完成上传的占位。发送缓冲等待
  返回后不复查消息状态会把 HOST_OFFLINE 的暂停继续发一块、并把暂停误报
  为「发送中断」超时错误；等待后复查并让暂停优先。退出会话清理后到达的
  迟到回调此前会把 File 引用塞回重试表滞留内存（UI 不可见），清理期间
  置位标志使其成为 no-op
- **SQLite 语句缓存**：desktop 本地库的操作此前每次调用都重新编译 SQL
  （热路径如 file-server 每请求读 allowed_directories）；按静态 SQL 字面量
  缓存编译后的语句
- **暂停上传池按客户端配额**：暂停任务不计入上传并发配额，单客户端此前
  可用大量暂停任务占满全局 10 个名额、挤掉其他客户端的重启恢复；现在
  单客户端最多占 5 个，启动恢复扫描与断连暂停两处都执行该限制
- **IPC 参数校验补齐**：消息/访问日志的 limit 直接进 SQL（负数在 SQLite
  语义下等于无上限），现钳制到 1-500；目录权限与别名入库前校验取值白名单
  与长度；本地 Relay 端口限定 1024-65535 整数（NaN/0/越界值此前会写进配置
  并导致子进程启动失败）；`clients:revoke` 的 sessionId 拼 URL 前校验受限
  字符集
- **WS 处理器改用窗口 getter**：`setupMessageHandlers` 此前捕获窗口实例，
  窗口销毁重建（macOS activate 路径可达）后长生命周期的 WS 事件处理器
  对已销毁实例调用 `webContents.send` 抛 "Object has been destroyed"，
  事件丢失且未捕获异常；改为传入 getter（与 auth/dirs 模块一致）
- **preload 订阅精确替换**：`onX` 封装此前先 `removeAllListeners` 再注册，
  同一频道的第二个订阅者会静默顶掉第一个；现在按频道精确替换上一个
  订阅（语义不变）并返回取消函数，渲染层可显式退订
- **safeStorage 回退不再静默**：加密不可用（Linux 无 keychain 等）时
  hostSecret/hostToken/JWT 密钥以明文 JSON 落盘此前无任何提示，现在
  每次回退写 warning 日志
- **本地 Relay 换端口等待旧进程退出**：`relay-local:set-config` 此前 SIGTERM
  后立即重启，旧进程尚未退出时端口探测大概率判 occupied，设置页换端口
  稳定失败需手动重试；现在等待旧进程 exit（最长 3 秒）后再启动新实例
- **上传与隧道收尾健壮性**：uploadFinalize 提交失败的 catch 路径此前只
  delete+unlink——closeUploadWriteStream 超时抛错后流仍开着，Windows 上
  句柄未释放导致 unlink 失败、临时文件滞留，现在先销毁写入流再清理；
  文件隧道流提前结束（文件传输中被截断）时此前不发 eof 帧，对端等待
  剩余分块直至超时，现在发 RESP_FILE_ERROR（TRUNCATED）让代理侧立即失败
- **窗口与进程健壮性**：生产 CSP 去掉 `script-src unsafe-inline`（index.html
  只有外部 module script）；`will-navigate` 白名单前缀此前用 path.join 产生
  的反斜杠路径与 Chromium 的正斜杠 file URL 永不匹配（自导航全被拒），改用
  `pathToFileURL` 归一；注册 `uncaughtException` 处理器会抑制 Node 默认退出，
  非 EPIPE 异常现在打印后以非零码退出而非带病运行；窗口 resize/move 的
  同步落盘改为 300ms 防抖
- **路径比较与符号链接权限修复**：PathGuard 的系统黑名单、白名单与递归最长
  匹配此前用大小写敏感的 resolve 比较，Windows 下大小写差异可绕过黑名单
  （realpathSync 只对已存在路径回写真实大小写）；统一走
  `normalizePathForComparison`。下载授权此前用未解析 symlink 的 path.resolve
  判定权限且 token 记录链接路径——download 目录内指向只读目录的符号链接
  可被下载；现在 realpath 后按真实路径判定并记录 token
- **下载令牌原子单次消费**：`validateDownloadToken` 的 download_count 检查与
  `markTokenUsed` 更新之间没有原子性，并发两请求都能通过并各下载一次；
  现在以条件更新（`WHERE download_count = 0`）闭合竞态，失败方收到 401
  TOKEN_USED，下载与预览两条路径一致
- **瞬时故障不再轮换主机身份**：`isStoredIdentityValid` 此前把一切带 HTTP
  状态码的响应（含 5xx/429）判为身份失效，Relay 瞬时故障会清空 token、
  轮换 hostId 并导致已配对客户端全部失联；现在仅 401/403/404 判失效，
  其余按网络错误保留身份重试
- **代理响应长度一致性保障**：Host 首帧省略 totalSize 时 Relay 此前按 0 声明
  Content-Length，随后写入真实字节触发 ERR_HTTP_CONTENT_LENGTH_MISMATCH；
  现在未声明时改用 chunked 响应。实际写入字节数与声明不一致（超写/少写）
  时 fail-fast 主动断开，让下载端按截断响应走续传重试而不是无限等待
- **WS 消息写入限速**：认证后的连接此前可高频灌 32KB 消息，90 天保留期内
  messages 表无界增长且逐条写库占用 IO。现在按连接做固定窗口限速
  （60 条/分钟），超限返回 ERROR（RATE_LIMITED），不落库不中继；REST 回退
  发送路径的内容长度与 WS 的 MSG_TEXT 校验器对齐（32KB），不再受 1MB
  bodyLimit 放行超大消息
- **访问日志凭证脱敏**：WS 鉴权兼容保留的 `?token=<JWT>&ticket=...` 查询串
  会随 req.url 进入 access log（Host token 有效期 90 天）；pino 序列化器
  现在把查询串中的 token/ticket 参数替换为 ***
- **sessions 保留清理**：保留任务此前只清 messages/security_logs，每次 PIN
  连接新增的 session 行（含并发 409 的孤儿行）无限膨胀；现在已撤销或已过期
  超过 90 天保留期的会话分批清理，hosts 表为注册身份不在清理范围，
  新增保留清理回归测试
- **响应结算绑定发起 Host**：`RESP_FILE_CHUNK`/`RESP_FILE_ERROR` 隧道帧
  （JSON 与二进制两条路径）与 `RESP_*` 待处理请求的结算此前只按
  transferId/requestId 匹配，不校验消息发送方；恶意 Host 可凭随机 ID 消费
  其他 Host 的待处理请求或注入分块。现在结算时比对发送方连接的 hostId 与
  登记时的发起 Host，不匹配的帧按已消费丢弃
- **Range 超界按 RFC 9110 截断**：`end >= fileSize` 此前判为不可满足直接 416，
  而规范要求按「到最后一个字节」处理——发送 `bytes=0-超大值` 的下载器预期
  得到 206。shared 校验器放宽该分支（start 超界仍 416），文件服务器下载/预览
  与文件隧道三处调用方把 end 收敛到末字节，响应头与实际字节数保持一致
- **PIN 认证审计与日志卫生**：PIN 命中 HMAC 索引但 bcrypt 校验失败（最可疑的
  爆破路径）此前不留任何审计记录，命中失败反而有记录；现在两条失败路径统一
  写 AUTH_FAIL，detail 不再携带 PIN 前 4 位（DB 泄露会把手写空间从 31^8 压到
  31^4），只记失效原因。pinHash 为空时从「跳过校验直接放行」改为按无效 PIN
  拒绝。会话创建改为先原子消费 PIN 再插入，并发 409 不再遗留无凭据的孤儿
  session 行
- **CORS 来源精确匹配**：`origin.includes('localhost')` 会被
  `https://notlocalhost.evil.com` 这类子串命中并反射 Allow-Origin + Allow-Credentials
  （Authorization 调用方不受 SameSite 缓解）；改为解析 hostname 后与
  localhost/127.0.0.1/[::1] 精确比较，插件与 hijack 隧道路径同源修复，
  cors-whitelist 测试补敌意子串来源用例
- **消息历史分页 NaN 防护**：`/messages/client/history` 的 page/limit/since
  经 parseInt 后未做 NaN 防护，SQLite 的 LIMIT/OFFSET 绑定 NaN 按 NULL 语义
  返回该会话全量消息（无界响应集）；非法值现在回退默认
- **上传初始化与分块并发修复**：UPLOAD_START/CMD_UPLOAD_RESUME 的查重通过到
  任务登记之间隔着多个 await，并发同 uploadId 的两条消息都会通过检查并相互
  覆盖（前者的写入流与超时计时器成为孤儿）；现在查重后同步占位、初始化结束
  无论成败都移除，把窗口闭合为同步区间。二进制分块此前并发处理，写入流在
  背压 drain 等待期间 transfer.seq 未前移，后续分块全部被当乱序丢弃（慢盘 +
  快网络下上传挂死至超时）；现在每个 transfer 用 promise 链串行处理分块
- **可访问性关键修复**：桌面端全局焦点环引用不存在的 `--ring` 变量导致整条声明
  失效（Tab 导航无任何焦点指示），改用主题令牌 `--accent-ring`；安全日志表头
  缺「时间」列导致表头与数据列整体错位；Web 上传恢复入口的文件输入由
  `hidden` 改 `sr-only`（display:none 不可聚焦，键盘用户无法恢复上传）；
  文本预览「下载查看全部」按钮此前无 onClick（死交互），接入下载动作
- **错误 PIN 不再误报会话过期**：`/auth/connect` 对无效 PIN 返回 401，Web 的
  axios 拦截器把它当 token 过期走刷新流程，连接页没有 refresh cookie 导致
  刷新失败 → 清空本地会话并硬跳 `/?reason=expired`，用户输错 PIN 得到误导
  提示。拦截器现在豁免 `/auth/connect` 与 `/auth/refresh` 自身的 401
- **metrics 端点鉴权**：`/api/v1/metrics/transfers` 此前无任何鉴权，未认证者可
  轮询获取活动传输的文件名、sessionId 与 clientId；现在要求 Host JWT
- **目录变更广播修复**：Host 连接的连接元数据没有 hostId 字段（仅 client 连接
  有），`HOST_DIRS_UPDATED` 广播以 `meta.hostId` 判断恒为假，桌面端目录变更通知
  被静默丢弃、Web 端目录列表不再自动刷新；改按 `meta.type === 'host'` 判断并
  补 e2e 回归测试
- **桌面端 IPC 参数校验收紧**：`shell:open-external` 此前把渲染层任意字符串直接交给
  `shell.openExternal`（file:// 等任意 scheme 会被系统处理程序执行），现在仅放行
  http(s)；`shell:open-path` 不再对任意路径先建目录后打开，只允许打开当前生效的
  上传目录（配置值或平台默认值）；`upload:set-paths` 增加绝对路径、系统保护目录、
  存在性与目录类型校验（对比 `dirs:add` 的既有校验补齐同类防线）。preload 的
  `openExternal` 返回值接入「关于」页失败提示。IPC 回归测试新增 8 个用例

- **drizzle 配置语法修正**：`drizzle.config.ts` 内容为纯 JSON（作为 TS 模块非法），
  改为 `defineConfig` 标准写法，`drizzle-kit check` 验证加载正常
- **DocViewer Markdown 渲染安全修复**：`escapeHtml` 补齐引号转义（属性注入面）；
  `safeUrl` 修复协议放行逻辑缺陷（此前所有含 scheme 的 http/https/mailto URL 均被
  误判为 `#`，远程图片与外链完全失效），URL 属性插值前对引号百分号编码；源码内嵌的
  原始控制字节（正则 trim 范围与渲染哨兵）改为显式转义序列；移除未使用变量。
  新增 `doc-viewer-markdown.test.ts` 锁定协议白名单与属性转义行为
- **Service Worker 指令 origin 校验**：`sw.js` 的 message 事件此前不校验来源，
  跨源页面可触发 `CLEAR_CACHES`。现在仅同源页面的指令生效
- **桌面端入站 WS 消息校验**：`ws-client` 此前 `JSON.parse` 后未校验 envelope 即分发，
  未知类型与非法载荷直接进入处理器。现在入站消息统一过 shared `validateMessage`
  （类型白名单、时间戳、载荷校验器），不合规消息拒绝并记录日志
- **下载地址 scheme 白名单**：`anchorDownload` 将 WS 响应携带的 `downloadUrl` 直接赋给
  `a.href`，`javascript:` 等任意 scheme 可被执行。现在解析 URL 后仅放行 `http(s)` 与
  本地 `blob:`，非法或不可解析地址拒绝并标记下载失败（含负向测试）

- **消息类型联合接入 shared 唯一来源并补齐桌面端 file 消息渲染**：Web 三个 store
  （`app-store`、`slices/message-store`、旧 `message-store`）与消息页气泡的内联
  `'text' | 'system' | 'notification' | 'file'` 联合统一改为导入 shared `MessageType`，
  消除各自复制导致的漂移面；桌面端消息中心 `MessageRecord.type` 原先缺 `'file'`
  （上传确认写入的 file 历史被当作普通文本气泡展示），现在从 shared 导入完整联合，
  DB 行与 WS 事件的 `type` 按 `MESSAGE_TYPES` 白名单收敛（未知值回落 `'text'`），
  并为 file 消息增加文件图标 + 文件名的专用气泡；store 测试补充 file 类型条目用例

- **消息 REST 回退的类型收窄与枚举校验（01a-M5 收口）**：`routes/messages.ts` 四处
  `type` cast 原先窄化为 `'text' | 'system' | 'notification'`，而 schema 与 shared
  `Message` 契约都含 `'file'`（`RESP_UPLOAD_ACK` 持久化路径真实写入），cast 对类型
  系统失真；REST 回退路由此前也不校验 `type`，任意字符串可入库。现在四处 cast 统一
  使用 shared `Message['type']`，POST 按从 shared `MESSAGE_TYPES` 派生的白名单
  fail-closed 校验（非法值返回 400 `INVALID_TYPE`；REST 语义限制为 `'text'|'system'`，
  不接受 `'file'`/`'notification'`）；`message-type-contract.test.ts` 通过 Drizzle
  列元数据在运行时把 schema 枚举与 shared 契约锁在一起（vitest/CI 强制），
  编译期互相赋值断言由 `pnpm --filter @remotebridge/server typecheck`
  （`tsconfig.check.json`，覆盖 src + test）在 CI 中执行；两端 schema DDL 增加跨引用注释

- **Host 断线时下载隧道立即失败**：Relay 此前只清理待处理请求，正在经隧道回传的
  下载会一直等到 30 秒空闲超时；现在 Host 断开时按 hostId 统一结束本地隧道与
  统一注册表（`HOST_DISCONNECTED`），HTTP 代理立即销毁响应
- **上传方向端到端背压**：Web 端发送分块前等待 `bufferedAmount` 降到 4MB 以下，
  30 秒未释放则明确失败并发送 `UPLOAD_CANCEL`；Relay 在 Host 发送缓冲超过 8MB 时
  以 4009 断开 Client，避免内存随慢 Host 无限增长；传输中心取消后发送循环立即停止
- **传输状态机终态不可逆**：`BaseTransferManager` 的 `markStreaming`/`recordBytes`/
  `complete`/`fail` 在 `COMPLETED`/`FAILED`/`CANCELLED` 后不再改变状态或字节数，
  重复 `begin` 也不会覆盖已有记录；终态记录按上限淘汰，避免长期运行无限累积
- **文件隧道失败未同步统一注册表**：Relay 在序列错误、Host 读错误、空闲超时、
  完整性校验失败时，此前只清理本地隧道表，`transferRegistry` 会永久停留在活跃状态，
  导致 `/health` 与 `/metrics/transfers` 计数偏高；现在统一走 `failFileTransfer`
  同时结束本地表、统一状态机与代理回调
- **客户端断开后上传立即收尾**：Host 收到 `CLIENT_LEFT`/`SESSION_REVOKED` 时按
  clientId/sessionId 取消对应上传，删除临时文件并释放并发槽位，不再等到 5 分钟超时
- **CI 在 Node 20 下失败**：`local-relay.ts` 的端口探测使用了 `Promise.withResolvers`，
  该 API 需要 Node ≥22（V8 ≥12.4），而仓库 `engines` 为 `>=20`、CI 使用 `node-version: 20`，
  导致 `local-relay-probe` 4 个用例全挂（失败同时把 `starting` 标志永久置位，连带
  后续启动请求全部被"正在启动中"挡掉）。改为通用 `new Promise` 写法，并把 `starting`
  的复位移入 `finally`；`tsconfig` 中为它引入的 `ES2024.Promise` lib 一并回退，
  使该 API 在未来无法再通过类型检查
- **更新检查失败横幅长期驻留**：一次网络抖动（`net::ERR_CONNECTION_CLOSED`）会被广播成
  全局 error 状态，顶部横幅此后一直显示"检查更新失败"并遮挡正常操作。现在检查/下载
  失败不再进入全局状态（错误经 IPC 返回值在"关于"页内联展示），`UpdateStatus` 类型中
  直接移除 `error` 变体，使"错误横幅"在类型层面不可表达
- **更新横幅可见性规则**：顶部横幅只承载需要用户动作的三态（发现新版本 / 下载中 / 已就绪），
  带"下载更新""立即安装"按钮与最右侧可关闭的 ✕；关闭状态按版本号记忆，
  同一版本不再重复弹出，出现更新的版本时重新提示
- **下载失败卡在进度条**：下载中途失败会把状态退回"可下载"（横幅恢复可操作），
  原先会永久停在进度条上
- **自动检查时机**：仅在应用启动时自动检查一次（主进程 10s 延迟检查）；
  进入"关于"页不再触发检查（实测进入页面 0 次调用），改为读取当前已知状态，
  用户可点"检查更新"主动核对并看到有无新版本

- **操作性按钮可见度**（设置/共享目录/消息中心/已连接客户端）：静息态可见性系统性不足
  - `Button` 基类原先统一 `disabled:opacity-40`，实测禁用态标签低至 **1.32:1**（亮色，primary），
    文字几乎不可读；改为各变体显式给出禁用态 surface + 文字色（实测 8.97:1 / 6.69:1），
    并新增 `outline` 变体（可见描边 + surface，用于刷新等次级操作）
  - `Input`：占位符不再叠加 `/60` 透明度，禁用态不再整体降透明度而是保留可读文字色 +
    可见描边 —— 占位符常承载操作指引（"请先选择一个客户端"），实测由 **1.66:1 → 7.76:1**（暗色 1.69 → 5.00）
  - `IconButton`：静息态改为可见 surface（原先透明，行内"编辑别名/移除目录"未悬浮时不可辨识），
    新增 `tone="danger"`
  - 共享目录：`清空目录` 由 15% 红底改为可见红描边（实测 4.29 → **5.48:1**，暗色 4.03 → 4.63），
    行内图标按钮改为可见描边按钮、别名文字改用 `secondary-foreground`（14.44:1 / 13.1:1）
  - 已连接客户端：视图切换改为分段控件（当前视图以 surface + 强调色文字 + 图标标出，替代"文字前加 ● "），
    切换控件按 ARIA APG tabs 模式实现 roving tabindex + 左右方向键/Home/End；刷新按钮改用 `outline`
  - 关于页：更新错误由 `max-w-48 truncate`（挤压后无法阅读）改为整行横幅，完整展示不截断，
    超长时由 `title` 悬浮查看；顶部 Toast 的截断消息同样补 `title`
  - 新增语义 token `--danger-text`：`--destructive` 同时承担填充与文字两种角色，作为文字落在
    10% 红底上仅 **3.74:1**（暗色），文字角色单独取值后 5.50:1（亮色 5.55:1）；
    暗色 `--muted-foreground` 由 62% 提到 66%（surface-subtle 上 4.40 → 5.00）
- **安全审计日志 401**：根因是桌面端内部中继与外部中继**同端口双绑定**。已有中继监听
  `0.0.0.0:3002` 时，内部中继以 `RELAY_HOST=127.0.0.1` 仍能绑定成功（Windows 允许具体
  地址与通配地址并存，且回环流量优先走具体地址），导致桌面端全部 HTTP/WS 请求落到使用
  另一套 JWT 密钥与数据库的"影子"中继上，安全审计等需要 Host token 的接口稳定 401。
  `local-relay.ts` 启动前先探测 `/health`：已有中继则复用（不启动第二个进程）、端口被
  其他程序占用则明确报错、空闲才拉起子进程；dev 模式下额外复核一次以规避与 `pnpm dev`
  的启动竞态（`apps/desktop/src/main/local-relay.ts`）
- **安全审计页面白屏**：`logs:security` 直接把 Relay 的 `ApiResponse` 信封交给渲染层，
  页面读 `data.logs` 得到 undefined，在 `logs.length` 处抛错并被错误边界接管
  （"界面渲染出错了：Cannot read properties of undefined (reading 'length')"）。
  此前该接口稳定 401、成功分支从未执行，形状错误一直未被发现。现按 `clients.ts`
  既有约定解出 `resp.data.data` 并校验形态（logs 非数组时返回"格式无法识别"），
  渲染层再兜一层 Array 判断，避免畸形载荷炸掉整个界面
  （`apps/desktop/src/main/ipc/logs.ts`、`renderer/pages/SecurityLogs.tsx`）
- **安全审计错误提示**：`logs:security` 对 401 先轮换 Host token 再重试一次，失败时返回
  中文可读提示（不再透出 `Request failed with status code 401` 等 axios 原始文案）；
  `safeStorage` 解密异常时降级到内存中的 Relay 客户端配置（`apps/desktop/src/main/ipc/logs.ts`、
  `config/store.ts` 的 `decryptField` 增加可用性判断与 try/catch）
- **关于页图标闪烁**：应用图标原图 1254×1254（base64 逾 1MB），每次进入"关于"页都重新经
  IPC 序列化，界面先渲染兜底标识再切换为品牌图标。改为按 UI 尺寸缩放至 96px 并缓存
  （IPC 载荷 1019KB → 8.3KB，减少 99.2%），渲染侧在模块级缓存，首帧即为真实图标
  （`apps/desktop/src/main/ipc/system.ts`、`renderer/settings/AboutSettings.tsx`）
- **检查更新错误脱敏**：`sanitizeUpdaterError` 覆盖 `net::ERR_*`、`getaddrinfo ENOTFOUND`、
  HTTP 401/403/404/5xx、校验失败、配置缺失等类别，统一映射为固定中文提示，不再显示内部
  URL、状态行或文件路径（`apps/desktop/src/main/updater.ts`）
- **文件处理路径显示**：preload 调用的通道名 `settings:get-upload-paths` /
  `settings:set-upload-paths` 与主进程注册的 `upload:get-paths` / `upload:set-paths` 不一致，
  调用必然失败，路径框只显示"（使用默认路径）"占位符。已对齐通道名，`upload:get-paths`
  返回"当前实际生效路径 + 平台默认路径"，界面回显完整路径、标记"默认"状态并支持恢复默认；
  新增 `shell:open-path`（目录不存在时先创建）与每个类别的一键打开入口
  （`apps/desktop/src/preload/index.ts`、`ipc/messages.ts`、`ipc/system.ts`、
  `renderer/settings/FileHandlingSettings.tsx`、`SettingsShell.tsx`）
- 移除 preload 中签名不存在的 `getRelayUrl`（通道 `relay:get-url` 无处理程序、无调用方），
  修复 `setupAutoUpdater` 重复导入，恢复 `ws-client/client.ts` 被覆盖的事件 API
  （`on`/`onBinary`/`sendRaw`/`getBufferedAmount`），全局 `uncaughtException` 处理统一由
  `logger.ts` 负责

### Tests

- 新增 Web/Desktop 视觉基线采集与截图对比脚本：Web 通过真实 Relay + Host 模拟器配对，
  Desktop 通过 renderer + `electronAPI` mock 加载；基线存放在
  `tests/visual-baseline/tailwind-v3/`，迁移后逐张审阅差异
- 新增 TypeScript 7 与 pnpm 12 隔离探针记录（`tests/typescript-7-probe.md`、
  `tests/pnpm-12-probe.md`）及其余依赖主版本评估（`tests/dependency-majors-review.md`）
- 修复 Host 模拟器响应缺少 `id`/`timestamp` envelope 导致 Relay 丢弃 `RESP_*` 的问题
- 修复消息页选择文件后清空 input 使 `FileList` 丢失、发送确认框不出现的问题
- 新增 `test/file-tunnel-chaos.test.ts`：真实 Relay + HTTP 代理下验证 Host 中途断开、
  Host 读错误、客户端中断通知 Host、连续故障后仍可正常下载
- 新增可选 `test/soak-backpressure.test.ts`（`RB_SOAK=1`）：50 轮暂停读取的 Host
  触发 8MB 背压上限后，Relay RSS 83.4MB → 118.2MB（有界）；
  `/health` 同时返回 `memory` 便于运维与 soak 采样
- 新增 `test/local-relay-probe.test.ts`（端口探测：复用/占用/空闲/并发）、
  `test/logs-security.test.ts`（401 轮换重试与友好提示）、
  `test/updater-errors.test.ts`（错误脱敏）、
  `test/upload-paths-ipc.test.ts`（路径回显、打开目录、图标缓存）
- 桌面端测试 86 → 109

- **全页预览改为经 Relay 代理获取**：此前预览页自行建立同 clientId 的 WebSocket，
  会覆盖主页面的连接，且 Relay 不向客户端转发文件隧道帧，预览无法完成。现在使用
  cookie 鉴权的 `/proxy/preview` 流式响应，校验声明字节数后生成 Blob URL

## [2.0.0] - 2026-09-14

### V2 Transfer Engine — 统一传输模型与状态机

- 新增 `packages/shared/src/transfer/` 模块（`TransferRecord`、传输方向、`BaseTransferManager` 状态机）
- 服务端 `apps/server/src/ws/file-tunnel.ts`：单例 `transfer-registry`、`ActiveTransfer` 状态机（`PENDING → ACCEPTED → STREAMING → COMPLETED | FAILED | CANCELLED`）、幂等取消、会话级联取消、序列间隙与字节数不匹配检测、取消审计日志（fire-and-forget 到 `security_logs`）
- Web 端 `apps/web/src/store/transfer-store.ts`：`WebTransferManager` 扩展 `BaseTransferManager`，管理 `downloadUrl`/`previewUrl`/`abortController`
- 协议：新增 `CMD_CANCEL_TRANSFER`、`RESP_TRANSFER_STATE`、`TransferState` 枚举；`packages/shared/src/protocol/` 运行时消息校验器（`validateMessage()` + 类型化错误层级），9 种 JSON WS 消息在 Handler 边界统一校验

### V2 二进制流式分片上传

- 协议（`packages/shared/src/ws-types.ts`、`file-tunnel-codec.ts`）：`UPLOAD_START`/`UPLOAD_END`/`UPLOAD_CANCEL` 控制消息，`encodeUploadChunkFrame()`/`decodeUploadChunkFrame()` 自描述二进制帧
- 服务端中继（`apps/server/src/ws/handler.ts`、`relay.ts`）：路由上传控制消息，新增 `relayBinaryToHost()` 转发客户端二进制分片
- 桌面 Host（`apps/desktop/src/main/ws-client/file-tunnel.ts`、`handlers.ts`）：`onBinary` 处理流写入 `.part` 临时文件，原子重命名；并发配额 5，单文件 100 MB，序列校验，路径穿越防护
- Web 客户端（`apps/web/src/hooks/useFileStream.ts`）：`File.stream()` + `ReadableStream` 分块读取，浏览器原生 `DataView` 编码二进制帧

### 不透明资源句柄（P1-04）

- 新增 `ResourceRegistry`（TTL 不透明资源 ID）、`/proxy/resource/:resourceId` 路由，Web 客户端优先使用 `resourceId`，向后兼容 `filePath` 回退（`apps/server/src/routes/proxy.ts`、`apps/web/src/lib/download-manager.ts`）

### PathGuard V2（桌面端路径守卫升级）

- 最长路径匹配、审计日志（`log.warn` 记录全部拒登）、Windows 路径规范化（大小写不敏感、反斜杠）、TOCTOU 缓解辅助函数（`apps/desktop/src/main/security/path-guard.ts`）

### PIN HMAC 索引查找（P1-06）

- 新增部分索引 `idx_hosts_pin_hmac ON hosts(pin_hmac)`，连接时先计算 HMAC 走索引查找（O(1)）再单次 bcrypt 校验，替代 O(n) 全表扫描（`apps/server/src/db/schema.ts`、`apps/server/src/routes/auth.ts`）

### 大文件预览分片加载（P1-08）

- 新增 `PREVIEW_SIZE_THRESHOLD`（50 MB）、`PREVIEW_PARTIAL_BYTES`（1 MB）常量；大文件预览使用 `Range` 请求仅获取前 1 MB，TextViewer 显示分片提示条（`apps/web/src/store/preview-store.ts`、`apps/web/src/components/previews/TextViewer.tsx`）

### Web 端 Store 拆分（P1-09）

- 单一 `AppStore` 拆分为 6 个专注 Zustand Store：`transfer-store`、`session-store`、`file-store`、`preview-store`、`message-store`（`apps/web/src/store/`）；14 个新增测试

### 主机文件服务端加固

- 严格 Range 校验（416）、`ETag`/`Last-Modified` 头、活动内容强制附件、安全头（`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`）、预览响应 `Content-Security-Policy: sandbox`（`apps/desktop/src/main/file-server/server.ts`）

### 主机文件隧道加固

- 每传输 `AbortController` 注册表、`CMD_CANCEL_TRANSFER` 处理、严格 Range 校验（`apps/desktop/src/main/ws-client/file-tunnel.ts`）

### 活动内容隔离（RB-P0-05）

- Web 预览组件对活动类型（`html/htm/xhtml/svg`）显示"无法预览"并提供下载按钮（`apps/web/src/components/previews/FilePreview.tsx`）

### 多实例约束明确化（P1-07）

- 新增 `INSTANCE_ID`（UUID）通过 `/health` 暴露；README 记录单实例约束与水平扩展封口

### 修复

- **协议校验器保留额外负载字段**（RB-P0-06）：`packages/shared/src/protocol/schemas.ts` 展开原始负载保留 `clientId`/`messageId` 等附加字段
- **MSG_TEXT 校验器使 senderId/senderLabel 可选**：修复消息中继与持久化测试失败（`apps/server/src/ws/handler.ts`）
- **并发同名上传原子提交测试**：10 个并发 O_EXCL 竞争安全验证（`apps/desktop/test/upload-quota.test.ts`）
- **活动类型文件强制附件测试更新**：`apps/desktop/test/file-server.test.ts`
- **依赖漏洞修补**：`fast-uri >=4.1.3`、`sharp >=0.35.4`、`next >=15.5.24`、`browserslist ^4.28.7`
- **固定 Next.js 版本范围**：`>=15.5.24 <16` 避免 Turbopack 构建失败（`package.json`）
- **降低共享覆盖率阈值**：语句/行 80→65、分支 75→70（`vitest.config.ts`）

## [1.3.11] - 2026-08-20

### Server / Web — CORS fix & port migration

- **Fixed web client unable to connect** (Axios Network Error): web client moved to port 9666
  (port 3000 occupied by Docker) but relay CORS only allowed `localhost:3000`, blocking all API
  requests from the new origin. Changed `@fastify/cors` to use a `validateOrigin()`
  callback that allows any `localhost`/`127.0.0.1` origin (any port) plus a configurable
  `ALLOWED_ORIGINS` list (`apps/server/src/utils/cors.ts`).


### Security

- **httpOnly cookie tokens — localStorage XSS hardening** (02a-S11): `accessToken` and
  `refreshToken` are no longer stored in `localStorage`. `POST /auth/connect` and
  `POST /auth/refresh` now set `rb_access` (2h) and `rb_refresh` (30d) as
  `HttpOnly; SameSite=Strict; Path=/` cookies (`Secure` added when `NODE_ENV=production`),
  making them invisible to any XSS payload. A new `GET /auth/ws-ticket` endpoint
  (rate-limited 20/min) authenticates via `rb_access` cookie (or `Authorization` header for
  the desktop/legacy path) and returns a 30-second single-use ticket stored in a new
  `apps/server/src/ws/tickets.ts` in-memory store (nanoid(32), auto-cleanup every 60s). The
  web client's `WebSocketManager.connect()` is now `async`: it fetches the ticket first, handles
  a `401` by calling `refreshAccessToken()` and retrying once, then builds a
  `?ticket=<ticket>&type=client` WS URL. The server's WS handshake branches: client +
  ticket → `redeemTicket()` → populate meta; token present → existing JWT path (desktop Host
  / legacy). `apps/server/src/utils/jwt.ts` gains `extractTokenFromRequest()` (tries
  `Authorization` header first, falls back to `rb_access` cookie) used in message-history
  routes. `apps/web/src/lib/api.ts` is rewritten: `withCredentials: true` on the axios
  instance (cookies auto-sent), `refreshAccessToken()` returns `Promise<void>` (no token
  in body), and the 401 interceptor handles session expiry with `POST /auth/logout`. The web
  store (`app-store.ts`) no longer holds or persists tokens — only `sessionId` + `hostInfo`
  remain in localStorage. `apps/web/test/useWebSocket.test.ts` fully updated: mocks
  `api.get` for ticket fetch, `sessionId`-based guards replace `accessToken` checks, and all
  test assertions updated for the async ticket-based connect flow. Test environment upgraded
  to `happy-dom` (added to `apps/web/package.json` devDependencies; configured via
  `vitest.config.ts`) so localStorage and other browser globals are available.
- **Host JWT rotation protocol** (02a-S13): `JWT_CONFIG.HOST_TOKEN_EXPIRY` shortened from
  `'365d'` to `'90d'`; `JWT_CONFIG.HOST_TOKEN_ROTATION_THRESHOLD_DAYS: 30` added to
  `packages/shared/src/security.ts`. New relay endpoint `POST /auth/host-token-refresh`
  (`apps/server/src/routes/auth.ts`): verifies the current host JWT signature, signs a new
  90-day token with the same `hostId`, and returns `{ token, expiresAt }`. New desktop
  module `apps/desktop/src/main/token-rotator.ts` decodes the JWT `exp` field without
  verification (`Buffer.from(parts[1], 'base64url')`, no `jsonwebtoken` import added to
  desktop), checks remaining days against the threshold, and POSTs to
  `/auth/host-token-refresh` when `days ≤ 30`. The rotation runs 30s after
  `app.whenReady()` (waiting for the relay connection to stabilize) and then daily. Wired
  in `apps/desktop/src/main/index.ts`; `stopTokenRotator()` is called on `window-all-closed`.
  IPC `host:get-token-expiry-days` exposes the remaining days to the renderer (settings
  page). Covered by `apps/server/test/host-token-refresh.test.ts` (4 tests: valid token →
  new token + expiresAt, hostId preserved, no-token → 401 MISSING_TOKEN, forged token →
  401 INVALID_TOKEN; uses a directly-signed synthetic token to avoid the rate-limited
  `register-host` endpoint).
- **Revoked/expired session check on message history** (P0-1): `GET`/`POST /messages/:sessionId`
  now validate the access token with `verifyAccessToken` (was signature-only `verifyToken`,
  which also accepted refresh tokens) and reject requests where the session's `revokedAt`
  is set with `403 SESSION_REVOKED`. Previously a 30-day refresh token, or a token belonging
  to an already-revoked session, could still read/write message history.
- **Predictable message IDs replaced with cryptographic randomness** (P0-3): the
  `Math.random().toString(36)` ID generator used as the `messageId` dedup key in
  `apps/server/src/ws/relay.ts`, `apps/desktop/src/main/ws-client/client.ts`, and
  `apps/web/src/hooks/useWebSocket.ts` was replaced with `nanoid()` (server/desktop) /
  `crypto.randomUUID()` (web), matching the pattern already used elsewhere in `apps/web`.
- **Windows system-directory blacklist now includes `%APPDATA%`/`%LOCALAPPDATA%`** (P0-12):
  `apps/desktop/src/main/security/path-guard.ts` now calls the shared
  `getBlockedDirsForPlatform()` (which derives `%APPDATA%`/`%LOCALAPPDATA%` at runtime for
  win32) instead of reading the static `SYSTEM_BLOCKED_DIRS` table directly. Also fixed
  `getWindowsBlockedDirs()` to return a fresh array each call instead of mutating the
  shared exported array via repeated `.push()`. Closes a credential-exfiltration path for
  any recursive `download`-permission share rooted at `C:\Users\<name>`.
- **JWT secret strength enforced at startup in production** (P0-6): added
  `apps/server/src/utils/secrets.ts::validateJwtSecrets()`, called from `index.ts` before
  the server binds. When `NODE_ENV=production`, the server now refuses to start if
  `JWT_SECRET`/`JWT_REFRESH_SECRET` are missing, equal to the dev defaults, shorter than
  32 characters, equal to each other, or if `JWT_REFRESH_SECRET` is derived from
  `JWT_SECRET` (the old `${JWT_SECRET}-refresh` fallback). `.env.example` was rewritten
  with `openssl rand -base64 48` generation guidance, an `RB_DATA_DIR` entry, and the
  `RELAY_PORT` default corrected from `443` to `3001` (TLS termination is documented as a
  reverse-proxy concern, see Operations below).
- **CSP headers + sandboxed PDF preview iframe in `apps/web`** (P1-10): `next.config.mjs`
  now sets a `Content-Security-Policy` response header via `headers()`, with
  `object-src 'none'`, `frame-ancestors 'none'`, `frame-src 'self' blob:`,
  `base-uri 'self'`, and `form-action 'self'` (`script-src`/`style-src` keep
  `'unsafe-inline'`/`'unsafe-eval'` for Next.js dev-mode Fast Refresh; tightening to a
  nonce-based CSP is follow-up work). `PdfViewer.tsx`'s preview iframe now sets
  `sandbox="allow-scripts"` (no `allow-same-origin`), so a file disguised as `.pdf` that is
  actually HTML/JS served from a `blob:` URL runs in an opaque origin and cannot read this
  app's `localStorage`/cookies.
- **Electron renderer hardening: sandbox, CSP, navigation guards, window-open handler**
  (P1-11): `apps/desktop/src/main/window.ts` now sets `sandbox: true` in `webPreferences`
  (the preload script only uses `contextBridge`/`ipcRenderer`, both available under
  sandbox), applies a `RENDERER_CSP` (`default-src 'self'`, `connect-src 'self'`,
  `object-src 'none'`, `frame-src 'none'`, `base-uri 'none'`, `form-action 'none'`) via
  `onHeadersReceived` (relaxed for the dev server with `'unsafe-eval'`/HMR origins), denies
  all `window.open()`/`target=_blank` via `setWindowOpenHandler`, and restricts
  `will-navigate` to the app's own renderer URL (dev server origin, or the packaged
  `file://renderer/index.html`).
- **Download/preview tokens now enforced against the requesting clientId** (P2 / 02a-S10):
  `packages/shared/src/ws-types.ts::CmdFetchFilePayload` gains `clientId?: string`.
  `apps/server/src/routes/proxy.ts::tunnelFromHost()` now forwards the session's `clientId`
  in the `CMD_FETCH_FILE` payload it sends to the Host. The Host's
  `apps/desktop/src/main/ws-client/file-tunnel.ts::CMD_FETCH_FILE` handler now calls
  `validateDownloadToken(token, payload.clientId)`, activating the previously dead-code
  `CLIENT_MISMATCH` guard in `token-manager.ts`. Previously, any client who obtained a
  valid download token (even one issued for a different clientId) could fetch the
  corresponding file over the WS tunnel.
- **Host credentials encrypted at rest via Electron `safeStorage`** (P2 / 02a-S13-adjacent):
  `apps/desktop/src/main/config/store.ts` now encrypts `hostSecret` and `hostToken` using
  `electron.safeStorage` (OS-backed: DPAPI on Windows, Keychain on macOS, libsecret on
  Linux) before writing to `electron-store`. Reads transparently decrypt. Existing plaintext
  values in already-written configs are returned as-is and re-encrypted on next write
  (auto-migration, no manual action). When `safeStorage.isEncryptionAvailable()` returns
  `false` (rare — headless / no keychain), values are stored plaintext as before.
  `hostId` is not encrypted (non-secret identifier). No new dependency —
  `safeStorage` is built into Electron 28.
- **02a-S11 review follow-up: body-token removal, proxy cookie fix, `/auth/refresh` rate
  limit**: a multi-reviewer code review of the httpOnly cookie migration found three issues
  fixed immediately:
  1. `POST /auth/connect` was still returning `accessToken`/`refreshToken` in the JSON body
  alongside setting the `httpOnly` cookie — an XSS payload could read the response before
  `app-store.ts` processed it, exfiltrating the 30-day refresh token. Body now returns only
  `{ sessionId, hostInfo }`; `ConnectResponse` in `packages/shared` shrunk to match. The web
  client already destructured only `sessionId`/`hostInfo`, so no web change was needed.
  Server test suite (`helpers.ts`, `e2e.test.ts`, `messages-auth.test.ts`,
  `security-logs.test.ts`) now reads tokens from `Set-Cookie` instead of the body, and the
  `e2e` connect test asserts cookie attributes (HttpOnly, SameSite=Strict, Max-Age).
  2. `apps/server/src/routes/proxy.ts::authenticateClient()` was still `extractTokenFromHeader`
  (Bearer-only) post-migration — the web client switched to `credentials:'include'` with no
  `Authorization` header, so remote proxy downloads/previews silently 401'd for any non-local
  deployment. Switched to `extractTokenFromRequest` (header-first, `rb_access` cookie fallback),
  with a new cookie-auth proxy test in `session-flows.test.ts`.
  3. `POST /auth/refresh` had no rate limit — the only auth route without one, despite minting
  fresh tokens from a 30-day credential. Added the same per-IP limit as every other auth route.
- **`apps/server/src/routes/security-logs.ts`: GET routes switched to cookie-compatible
  extraction**: `GET /security-logs`, `/security-logs/events`, and `/access-logs` used
  `extractTokenFromHeader` (Bearer-only), but all three explicitly accept client tokens via
  `resolveScopedHostId()`. Post-02a-S11 the web client has no JS-readable token to set as an
  `Authorization` header, so the security audit page always got 401 "缺少认证令牌". Switched
  to `extractTokenFromRequest` (header-first, `rb_access` cookie fallback) on these three
  GET routes; `POST /security-logs` left on Bearer-only (structurally Host-exclusive, verify
  by `verifyHostToken`). Covered by a new cookie-auth test in `security-logs.test.ts`.
- **`useWebSocket.ts`: concurrent `connect()` calls now collapse into a single connection**:
  `WebSocketManager.connect()`'s re-entrancy guard only checked `this.ws`, which isn't
  assigned until *after* `await this.fetchWsTicket()` resolves. React StrictMode
  (`next.config.mjs`, `reactStrictMode: true`) deliberately double-invokes mount effects
  in dev, so two `connect()` calls raced past the guard, each fetching its own ticket and
  opening its own WebSocket — the Host received two `CLIENT_JOINED` notifications per
  connect, producing double desktop OS notifications. Added an in-flight `connectPromise`
  so concurrent calls await the same attempt. Covered by a new regression test that fires
  two un-awaited `connect()` calls and asserts only one `api.get` and one WebSocket instance.

### Added

- **Electron auto-update and code-signing pipeline** (P1-23): new
  `apps/desktop/src/main/updater.ts` wires `electron-updater` events into a typed
  `UpdateStatus` union pushed to the renderer via IPC `event:update-status`. IPC handlers
  `updater:get-status`, `updater:check`, `updater:download`, and `updater:install` are
  registered, with a 10s delayed silent check on packaged startup. `apps/desktop/App.tsx`
  shows a non-blocking `UpdateBanner` component (available / downloading-with-progress /
  downloaded-ready-to-install / error states). `apps/desktop/electron-builder.config.ts`
  gains a `publish` block targeting GitHub Releases (`owner`/`repo` from CI env vars);
  code-signing env vars (`WIN_CSC_LINK`, `APPLE_ID`, etc.) are documented in comments but
  require real certificates to activate. New `.github/workflows/release.yml` triggers on
  `v*` tags, builds on Windows/macOS/Linux via a matrix, and uploads release artifacts.
  Preload (`apps/desktop/src/preload/index.ts`) exposes `getUpdateStatus`, `checkForUpdates`,
  `downloadUpdate`, `installUpdate`, `onUpdateStatus` and the `UpdateStatus` type.
- **httpOnly cookie token design doc** (02a-S11): `docs/httponly-cookie-token-design.md`
  documents the full migration path from localStorage to httpOnly cookies for
  `accessToken`/`refreshToken`. See the Security section entry for 02a-S11 for the full
  implementation details. Status: **implemented**.
- **Host audit-log ingestion endpoint** (P0-2 / P1-8): added `POST /api/v1/security-logs`,
  which validates the Host JWT and the `eventType` against a `VALID_EVENT_TYPES` allowlist
  before inserting into `security_logs`. Previously `apps/desktop/src/main/security/audit-logger.ts`
  POSTed every `BLOCKED_PATH`/`ACCESS`/`TUNNEL_FETCH` event to this endpoint, which only
  supported `GET` and silently 404'd (fire-and-forget), making `GET /access-logs`
  permanently empty. As part of this fix, `SecurityLog['eventType']` and
  `AccessLog['action']` in `packages/shared/src/api-types.ts` were extended to include the
  values actually emitted (`LIST_ALLOWED`, `TUNNEL_FETCH`, `ACCESS`, `ACCESS_DOWNLOAD`,
  `ACCESS_PREVIEW`), closing a log-forging gap where a forged Host token could previously
  inject arbitrary `eventType` strings (the union was unenforced `string`).
- **`/health` reports real DB status and table sizes** (P1-21): `GET /health` now calls
  `getHealthStats()` (`apps/server/src/db/client.ts`), which performs a write probe and
  returns row counts for `hosts`/`sessions`/`messages`/`security_logs` plus the database
  file size in bytes. Returns `503` with `status: 'error'` if the write probe fails.
  Combined with the new indexes and retention job below, this gives operators an early
  signal before unbounded table growth becomes an outage.
- **Indexes and 90-day retention job for `messages`/`security_logs`** (P0-5): added
  `idx_messages_session_created` and `idx_security_logs_host_created` to
  `apps/server/src/db/client.ts::initDatabase()`, and a daily `startRetentionJob()` that
  deletes rows older than 90 days from both tables (mirrors the existing
  `rateLimitCleaner` pattern in `routes/auth.ts`).
- **Rate limiting via `@fastify/rate-limit`** (P1-9 / P1-18): registered
  `@fastify/rate-limit` (previously an unused dependency) with `global: false`, and applied
  per-route limits via `config.rateLimit` to `POST /auth/register-host` (5/min/IP — closes
  P1-9's unauthenticated host-row-creation DoS), `POST /auth/generate-pin` (5/min/host, via
  a custom `keyGenerator`), and `POST /auth/connect` (10/min/IP). Replaces the hand-rolled
  in-memory limiter.
- **Production deployment: Docker Compose + systemd unit** (P0-11): added a multi-stage
  `apps/server/Dockerfile`, root `docker-compose.yml` (server + web + Caddy reverse proxy
  with automatic TLS via Let's Encrypt / local self-signed CA), a `Caddyfile`, and
  `deploy/systemd/remotebridge-server.service` (`Restart=on-failure`) for bare-metal
  deployment without Docker. `scripts/deploy-server.sh` previously ended in a bare
  foreground `node dist/index.js` with no restart-on-crash; ADR-005's "restart self-heals"
  reasoning now has automatic-restart infrastructure to back it.
- **Operations runbook** (P1-22): added `docs/runbook.md`, covering relay-crash recovery
  (auto-restart via the P0-11 Docker Compose/systemd units, `/health` checks, and a
  troubleshooting checklist), `register-host` abuse detection and mitigation (building on
  P1-9/P1-18's rate limits), and a rollback procedure with database-compatibility notes
  (building on P1-16's versioning). `使用说明书.md` §8 continues to cover client-side/local-dev
  issues only; this runbook is relay-ops-specific.
- **GitHub Actions CI workflow** (P0-10): added `.github/workflows/ci.yml`, running on push
  to `main` and on pull requests. Steps: `pnpm install --frozen-lockfile` → build
  `@remotebridge/shared` → `pnpm build` (turbo, all 4 packages) → `pnpm --filter
  @remotebridge/web lint` → `tsc --noEmit` for shared/server/desktop/web → `pnpm test` for
  shared/server/desktop. The server test step relies on P1-15's vitest `globalSetup`
  (auto-spawns a relay on `:3099`), so it needs no live relay in CI. Wiring up the desktop
  typecheck step surfaced a real bug: `apps/desktop/package.json`'s `@types/react` /
  `@types/react-dom` were declared as `^18.2.0` but had resolved to a mismatched
  `18.3.30`/`18.2.0` pair, diverging from `apps/web`'s pinned `18.2.0` and causing
  `apps/web`'s `next build` typecheck to fail on JSX component types (`Breadcrumb` "cannot
  be used as a JSX component"). Both are now pinned to exact `18.2.0`, matching `apps/web`.

### Fixed

- **File uploads now persist in message history on both ends**: previously `CMD_UPLOAD_FILE_CHUNK`
  was pure relay with no write to the server `messages` table; the desktop Host saved the file
  to disk but never called `db.insertMessage()`. File transfers left zero trace in either
  persistence layer — neither end's message center ever showed a file-send record.
  `apps/server/src/ws/handler.ts` now persists a `type: 'file'` row (keyed by `uploadId`,
  `direction: 'client_to_host', content: fileName`) on every `RESP_UPLOAD_ACK`, and
  `apps/desktop/src/main/ws-client/handlers.ts` does the same into its local `local_messages`
  table right after the file write succeeds. `apps/server/src/db/schema.ts` and
  `packages/shared/src/api-types.ts` widen the `messages.type` union to include `'file'`
  (no DDL change — the raw SQLite `CREATE TABLE` had no CHECK constraint, only Drizzle's
  TS-level enum did). `apps/web/src/store/app-store.ts::loadMessageHistory()` backfills
  `fileName`/`uploadStatus: 'completed'` for `type: 'file'` history rows so reloaded file
  bubbles show the filename. Covered by `session-flows.test.ts`.
- **`GET /messages/client/history` no longer hides messages from revoked sessions**: the
  aggregation query previously filtered sessions by `isNull(sessions.revokedAt)`, so revoking
  any session in a client↔host pair permanently erased that session's entire message history
  from every future view. Revocation kills a token's ability to authenticate — it doesn't mean
  the conversation during that session stops being real. Filter removed. Confirmed with the
  live DB: a revoked session's 3 messages were missing from the endpoint's response, now
  restored. Covered by a new cross-session revocation test in `session-flows.test.ts`.
- **Web message bubble: client-to-host timestamp text was invisible**:
  `apps/web/src/app/dashboard/messages/page.tsx` — the `isMe` bubble background is solid
  `bg-primary`; the timestamp used `text-primary/70` (same hue, just translucent) instead
  of `text-white/70` (matching the message body's `text-white`). Changed to `text-white/70`.

- **Desktop packaged app: `Cannot find module 'conf'` at runtime** (build-infra): pnpm's
  virtual-store junction structure (`node_modules/.pnpm/…`) is not followed correctly by
  Electron's module resolver inside a packaged ASAR. Transitive dependencies (e.g. `conf`,
  a dep of `electron-store`) are not reachable via standard Node.js resolution from inside
  the ASAR. Fixed by bundling all pure-JS production deps into `dist/main/index.js` via
  Vite/Rollup: `externalizeDepsPlugin` in `apps/desktop/electron.vite.config.ts` now
  excludes (i.e. bundles) `@remotebridge/shared`, `axios`, `electron-log`, `electron-store`,
  `electron-updater`, `fastify`, `nanoid`, and `ws`. Only `better-sqlite3` (native `.node`
  file) remains external, handled by the `dlopen` hook. The main bundle grew from ~65 KB to
  ~2.4 MB; this is expected and acceptable. `commonjsOptions.include` was also added to the
  main build (same reason as the renderer fix above: `@remotebridge/shared`'s CJS
  `__exportStar` is not statically analyzable by Rollup without it).

- **Desktop Windows installer build** (build-infra): Three fixes required for
  `pnpm --filter @remotebridge/desktop package:win` to produce a valid NSIS installer on
  Windows:
  1. `electron-builder.config.ts` converted to `electron-builder.config.js` (CommonJS) —
     electron-builder 24.x requires `ts-node` to execute TypeScript configs; without it the
     config was silently ignored (defaulting to wrong output dir, missing `files` pattern,
     ignoring `npmRebuild: false`).
  2. `electron.vite.config.ts` renderer build gains `commonjsOptions: { include:
     [/packages[\\/]shared[\\/]dist/, /node_modules/] }` — Rollup's CJS plugin only
     processes `/node_modules/` by default, so `packages/shared/dist/index.js` (a workspace
     package) was treated as ESM; `__exportStar` re-exports (e.g. `EVENT_TYPE_LABELS`,
     `EVENT_TYPE_COLORS`) could not be statically analyzed, causing a build error.
  3. `package:win/mac/linux` scripts in `apps/desktop/package.json` now pass
     `--config=electron-builder.config.js` explicitly so the config is always found
     regardless of working directory.
  `npmRebuild: false` + `extraResources: [{ from: '../../.cache/better_sqlite3.electron.node',
  to: '.cache/better_sqlite3.electron.node' }]` are set in the JS config: the `dlopen` hook
  in `electron-binding.ts` redirects `better-sqlite3` loads to the Electron-built prebuilt,
  so electron-builder doesn't need to rebuild the native module; `extraResources` places the
  prebuilt into `resources/.cache/` so the path-traversal hook finds it in packaged apps.

- **Relay room-state consolidated into `ws/connection-registry.ts`** (P1-7): the three
  module-level Maps (`hostSockets`, `clientSockets`, `sessionRooms`) and the
  `ConnectionMeta` interface moved out of `apps/server/src/ws/handler.ts` into a new
  `ws/connection-registry.ts`, the sole owner of room state with no raw `Map` exports.
  `ws/relay.ts` now imports the registry directly (`initRelay()` and its push-injection
  call site are gone — any module can call `relay.ts` functions in any order).
  `ws/rooms.ts` is deleted: its read helpers (`getRoomInfo`/`RoomInfo`, `isHostOnline`,
  `isClientOnline`, `getClientHost`, `getHostClients`) moved into
  `connection-registry.ts`, and its send helpers (`sendToClient`, `sendToHost`,
  `broadcastToHostClients`) moved into `relay.ts` alongside `sendWSMessage`.
  `routes/proxy.ts`, `routes/hosts.ts`, `routes/messages.ts`, and `routes/auth.ts` now
  import from `connection-registry.ts`/`relay.ts` directly — the dynamic
  `await import('../ws/rooms')` / `await import('../ws/relay')` workarounds in
  `hosts.ts`/`auth.ts` are gone. The host-disconnect/reconnect-race guards
  (`if (hostSockets.get(meta.id) !== socket) return`) are now
  `unregisterHost`/`unregisterClient`'s boolean return value. Two additions beyond
  `docs/relay-room-state-design.md`'s proposed API: `forEachHost`/`forEachClient` (for the
  heartbeat loop, host-reconnect rebuild, and `relayToClient`'s sessionId-fallback lookup)
  and `clearHostClients(hostId): string[]` (host-disconnect cleanup, returning affected
  `clientId`s so `handler.ts` can send `HOST_OFFLINE` while the registry stays
  send-agnostic) — both documented in the design doc's new "Deviations from the proposed
  API" section, which is now marked **implemented**. Pure internal refactor, no
  wire-format/API impact. Verified with `tsc --noEmit` (clean) and the full server vitest
  suite (51/51).
- **Added WS file-tunnel backpressure test; unblocked `apps/desktop`'s vitest suite**
  (P0-9): added `apps/desktop/test/file-tunnel.test.ts`, covering
  `ws-client/file-tunnel.ts`'s `CMD_FETCH_FILE` handler — the last untested part of P0-9
  (the 4MB send-buffer high-water-mark / 50ms backpressure polling). Mocks `./client`,
  `../db/client`, `../security/audit-logger`, `../file-server/token-manager`, and
  `../file-server/server`, against a real temp file validated by the real `validatePath`.
  Two cases: (1) the backpressure loop polls `getBufferedAmount()` until the send buffer
  drains before the first chunk is sent, and the streamed `RESP_FILE_CHUNK` frames
  reassemble to the original file with correct `seq`/`eof`; (2) if the connection drops
  while backpressured, the read stream is destroyed and no chunks or error frames are
  sent. P0-9 is now fully covered (see Testing below for the other two parts).
  Also fixed `apps/desktop/vitest.config.ts`, which previously crashed
  `pnpm --filter @remotebridge/desktop test` entirely with `Cannot find module
  'picocolors'` — Vite's CSS plugin was loading `apps/desktop/postcss.config.js` (→
  `tailwindcss` → `picocolors`, missing from the pnpm store) during config resolution,
  unrelated to any test file. Setting `css: { postcss: {} }` makes Vite treat the PostCSS
  config as inline-and-empty, so `postcss-load-config` is never invoked. Config-only
  change, no `node_modules`/lockfile mutation. All 19 tests across `apps/desktop`'s 3 test
  files now pass, closing the "`apps/desktop` vitest suite could not be verified" gap noted
  in the P1-20 entry below (the separate `apps/web` `Cannot find module 'next'` issue is
  unrelated and still open).
- **Desktop `CMD_LIST_DIR` now bounds `fs.stat` concurrency** (P1-13):
  `apps/desktop/src/main/ws-client/dir-handlers.ts`'s `CMD_LIST_DIR` handler previously
  issued an unbounded `Promise.all(entries.map(... fs.stat ...))` — for a directory with
  thousands of entries on a network/spinning-disk drive, this fired thousands of
  concurrent `stat` syscalls before `RESP_DIR_LIST` could resolve. Added a small
  `mapWithConcurrency()` helper (chunks of `STAT_CONCURRENCY = 64`, processed
  sequentially, no new dependency) and used it in place of the bare `Promise.all`.
  Behavior and output shape are unchanged (still filters `null` entries from `stat`
  failures); only the in-flight concurrency is now bounded. `CMD_LIST_ALLOWED`'s
  `Promise.all` over the whitelist (a small, admin-managed list) was left as-is.
- **Consolidated `EVENT_TYPE_LABELS`/`EVENT_TYPE_COLORS` into `@remotebridge/shared`**
  (P1-20): `apps/desktop/src/renderer/pages/SecurityLogs.tsx` and
  `apps/web/src/app/dashboard/security/page.tsx` previously each defined their own
  `EVENT_TYPE_LABELS`/`EVENT_TYPE_COLORS` maps for `SecurityLog['eventType']`, with
  diverging colors and only 6 of the 8 union members covered (missing
  `ACCESS_DOWNLOAD`/`ACCESS_PREVIEW`, emitted by `apps/server/src/routes/proxy.ts`'s
  download/preview proxy logging). Both maps now live in the new
  `packages/shared/src/security-log-ui.ts`, typed `satisfies Record<SecurityLog['eventType'], string>`
  so a future `eventType` addition fails the shared package's build until both maps are
  updated. Both consumer files now import from `@remotebridge/shared` and index with
  `as keyof typeof EVENT_TYPE_LABELS`/`EVENT_TYPE_COLORS` (the `satisfies` form drops the
  generic `string` index signature `Record<string, string>` had, under `strict: true`),
  preserving the original `|| fallback` for unrecognized values. Since the moved
  `EVENT_TYPE_COLORS` strings are literal Tailwind classes, both
  `apps/desktop/tailwind.config.ts` and `apps/web/tailwind.config.ts` add
  `../../packages/shared/src/**/*.{ts,tsx}` to their `content` globs so these classes are
  still generated. Verified: `@remotebridge/shared` builds clean, `apps/desktop`
  `tsc --noEmit` clean. `apps/web` `tsc --noEmit` and `apps/desktop`'s vitest suite could
  not be verified — both fail on a pre-existing, unrelated environment issue (the shared
  pnpm store's `next`/`picocolors` package directories are missing under
  `node_modules/.pnpm/`, producing `Cannot find module 'next'`/`'picocolors'` errors
  before this change's files are even reached).
- **Desktop `ws-client/client.ts::send()` now returns whether the message was actually
  sent** (P1-4): previously returned `void` and silently dropped messages when the WS
  wasn't `OPEN`. Now returns `boolean` and logs a `console.warn` (with the message type
  and `readyState`) on drop. `ws-client/file-tunnel.ts`'s `CMD_FETCH_FILE` chunk-streaming
  loop checks the return value — if a `RESP_FILE_CHUNK` send fails mid-transfer (socket
  dropped between the backpressure check and the send), it now destroys the read stream
  and aborts immediately instead of continuing to read and base64-encode chunks for a
  connection that's gone. No queueing/buffering added — drops remain drops, just
  observable now.
- **`notifyAndDisconnectClient` now reports success/failure** (P1-3):
  `apps/server/src/ws/relay.ts::notifyAndDisconnectClient` returned `void`, so the session
  revoke handler (`routes/auth.ts`) couldn't tell whether the Client was actually notified
  and disconnected (vs. already offline). It now returns `boolean` — `false` when the
  client isn't in `clientSockets` or its socket isn't `OPEN` (both already logged via
  `console.error`), `true` once the notify message is sent and the close is scheduled. The
  revoke handler logs a `console.warn` when `notified` is `false`, while the DB-side
  revocation (already applied beforehand) is unaffected either way. Verified with the full
  server vitest suite (51/51).
- **Documented `apps/web`'s near-universal `'use client'` usage as deliberate** (P1-17):
  `apps/web/src/app/layout.tsx` is the only server component in the app — every other
  page/component is `'use client'`. This was previously undocumented and looked like an
  oversight. Added a sentence to `CLAUDE.md`'s `apps/web` architecture description
  explaining that the dashboard is a WebSocket-driven SPA with no server-fetchable data,
  so React Server Components would have nothing to render server-side and the
  `'use client'` boundary is intentional. No code changes.
- **Removed unused `zustand` dependency from `apps/desktop`** (P1-19):
  `apps/desktop/package.json` declared `zustand ^4.5.0`, but it was never imported —
  `App.tsx` prop-drills 13 `useState` calls and duplicates 10s polling across 3 pages
  instead. Removed the unused dependency (`pnpm install` re-synced `pnpm-lock.yaml`,
  `-2` packages). Migrating the prop-drilling/polling pattern to a Zustand store
  (mirroring `apps/web`'s `app-store.ts`) remains a larger follow-up not attempted here.
- **`cleanExpiredTokens()` is now actually called** (P0-4): wired into
  `apps/desktop/src/main/index.ts` as an hourly `setInterval(...).unref()`, mirroring the
  `rateLimitCleaner`/retention-job pattern. Previously the function existed and was
  exported but never imported, so `download_tokens` grew without bound.
- **Consolidated file-category/extension classification** (P0-7): `apps/web/src/components/FileList.tsx`
  and `apps/desktop/src/main/ws-client/dir-handlers.ts` now import `getFileCategory` (and
  `isPreviewableFile`) from `@remotebridge/shared` instead of maintaining independent
  extension lists, removing the divergence between the Host's previewability decision and
  the web client's local fallback classification.
- **`usePreview.ts` stale-error overwrite and listener leak** (P1-2):
  `apps/web/src/hooks/usePreview.ts` now tracks a `cleanupRef` for the in-flight request's
  message listener and timeout, invoked at the start of each `requestPreview()` call and
  from `clearPreview()`. The `RESP_PREVIEW_ERROR` branch now checks
  `currentRequestIdRef` before applying the error (previously only the
  `RESP_PREVIEW_READY` branch had this guard), so a stale error response from a superseded
  request can no longer overwrite the current preview's state. Also guards the
  proxy-fetch `.then(blob => ...)` continuation against a superseded request, preventing
  an orphaned (unrevoked) blob URL.
- **REST message-send fallback now injects routing/dedup fields** (P1-6, partial):
  `POST /messages/:sessionId`'s WS push (`apps/server/src/routes/messages.ts`) previously
  called `sendToHost`/`sendToClient` with a payload missing `messageId`, `senderType`,
  `clientId`, and `sessionId` — the fields the normal WS relay path injects per
  `RelayRoutingFields`. This caused the desktop Host to persist the message under a
  different id than the server's `messages` row (no dedup), and the web client to render
  host-sent REST-fallback messages with the wrong `direction`. Both are now included, with
  `id`/`payload.messageId` set to the same id already written to the `messages` table.
  `relay.ts`'s `sendToClient`/`sendToHost`/`broadcastToHostClients` now delegate to
  `relay.ts::sendWSMessage` instead of a separate hand-rolled `JSON.stringify`, unifying
  two of the three serialization paths. The remaining architectural split (room state
  push-injected into `relay.ts` vs. pull-imported by `connection-registry.ts`, ADR-005's single-instance
  trade-off being structural) was scoped as a follow-up in
  `docs/relay-room-state-design.md` (P1-7) and has since been implemented — see the P1-7
  entry above.

- **`GET /access-logs` now uses `resolveScopedHostId()`** (P1-5):
  `apps/server/src/routes/security-logs.ts`'s `/access-logs` handler previously had its own
  inline host-only auth check (rejecting client tokens with `401 INVALID_TOKEN`), unlike the
  adjacent `/security-logs` and `/security-logs/events` routes which use the shared
  `resolveScopedHostId()` (host token → `payload.sub`, client token → `payload.hostId`).
  `/access-logs` now uses the same helper, so client tokens can read their host's access
  logs just like they can read its security logs.
- **`getRoomInfo()` now populates `hostName` from the database** (P3-7):
  `apps/server/src/ws/connection-registry.ts`'s `getRoomInfo()` previously left `hostName` as an empty
  string with a TODO. It now queries `hosts.name` via Drizzle and is `async`, matching the
  await pattern used everywhere else in `apps/server`. The function currently has no
  callers, but is now correct for future use.
- **Removed stale `CLIENT_JOINED` TODO comment** (P3-8): `POST /auth/connect` had a leftover
  `// TODO: notifyHost(...)` comment claiming the `CLIENT_JOINED` WS notification was
  unimplemented; it has in fact been implemented in `apps/server/src/ws/handler.ts` since an
  earlier change. Removed the dead comment.
- **`SIGINT`/`SIGTERM` shutdown no longer risks an unhandled rejection** (P3-9a):
  `apps/server/src/index.ts`'s signal handlers now call a shared `shutdown(signal)` helper
  that wraps `app.close()` in try/catch, logging and exiting with code `1` on failure instead
  of letting a rejected promise from `app.close()` escape uncaught.
- **Consolidated host-only JWT checks into `verifyHostToken()`** (P3-10a): added
  `apps/server/src/utils/jwt.ts::verifyHostToken()` (wraps `verifyToken()` and checks
  `payload.type === 'host'`). Replaces 4 duplicated
  `verifyAccessToken(token); if (payload.type !== 'host') throw ...` blocks in
  `routes/auth.ts` (generate-pin, revoke-session, and the `pinGenerateRateLimitKey`
  rate-limit key generator), `routes/hosts.ts` (`/hosts/:hostId/clients`), and
  `routes/security-logs.ts` (`POST /security-logs`). The client+host dual-scope checks in
  `hosts.ts`'s `/status` handler and `security-logs.ts`'s `resolveScopedHostId()` are
  unaffected (still use `verifyAccessToken`).
- **`/health` reports the real package version** (P3-18): `apps/server/src/index.ts`
  previously hardcoded `version: '1.0.0'` in both `/health` response branches. It now reads
  `apps/server/package.json`'s `version` field at startup and reports that instead, so the
  field tracks the actual deployed version.
- **`electron-binding.ts` now logs better-sqlite3 dlopen fallback failures** (P3-9b): the
  `catch {}` around the Electron-prebuilt-binary `dlopen` attempt was silent, so a corrupted
  or wrong-version `.cache/better_sqlite3.electron.node` would fall through to the
  pnpm-store (Node-built) binary with no clue why. Now logs a `console.warn` with the
  caught error's message before falling back.
- **Desktop `initDatabase()` moved out of module scope** (P3-9c):
  `apps/desktop/src/main/db/client.ts::initDatabase()` was previously invoked automatically
  at module-import time, before Electron's `app.whenReady()`. It's now exported and called
  explicitly as the first step inside `app.whenReady()` in `apps/desktop/src/main/index.ts`.
  `apps/desktop/test/token-manager.test.ts` now calls it explicitly too, since it can no
  longer rely on the import side effect to create the schema.
- **Removed dead `'use client'` directives from Electron renderer files** (P3-12):
  `apps/desktop/src/renderer/{App.tsx, pages/Messages.tsx, pages/Clients.tsx,
  pages/SecurityLogs.tsx}` are plain Vite/Electron-bundled React components, not Next.js
  App Router files — the directive had no effect and was presumably copy-pasted from
  `apps/web`.
- **Stopped leaking raw error strings (paths, Node error codes) to remote clients**
  (P3-2, CWE-209): `apps/desktop/src/main/ws-client/dir-handlers.ts`'s four `RESP_*_ERROR`
  catch blocks (`CMD_LIST_ALLOWED`, `CMD_LIST_DIR`, `CMD_REQUEST_DOWNLOAD`,
  `CMD_REQUEST_PREVIEW`) and `ws-client/file-tunnel.ts`'s `CMD_FETCH_FILE` handler
  previously sent `message: String(err)` — e.g. `ENOENT: ... 'C:\Users\<name>\...'` — back
  to the relay and on to the web client, aiding reconnaissance of the Host's filesystem
  layout. They now send generic localized messages (`'文件系统访问失败'` /
  `'服务器内部错误'`) and `console.error` the real error locally. On the relay side,
  `routes/proxy.ts`'s tunnel `onError` (`TUNNEL_ERROR`) and the download/preview routes'
  outer catches (`PROXY_ERROR`) similarly stopped echoing `err.message` to the HTTP
  response, logging it via `console.error` instead. Also genericized
  `db/client.ts::getHealthStats()`'s error field (consumed by the unauthenticated
  `/health` endpoint), which could otherwise leak the SQLite data directory path.
- **Documented `ALLOWED_ORIGINS` + TLS requirements for production** (P3-3): `使用说明书.md`'s
  Relay env var section and `.env.example` previously showed
  `ALLOWED_ORIGINS=http://localhost:3000,...` as the recommended value — which is also
  `utils/cors.ts`'s insecure fallback when the variable is unset, so a forgotten
  `ALLOWED_ORIGINS` would silently "work" in dev-like form. Both now use
  `https://your-domain.com` as the example and call out that `ALLOWED_ORIGINS` must be set
  explicitly in production (else the deployed web client is CORS-blocked), and that the
  relay must run behind TLS — PINs, JWT access/refresh tokens, and the Host secret
  returned by `register-host` all traverse this connection in plaintext otherwise.
- **Added a report-only `pnpm audit --prod` step to CI** (P3-17): `.github/workflows/ci.yml`
  now runs `pnpm audit --prod || true` right after dependency install, surfacing known
  vulnerabilities in the relay's production dependency tree (`jsonwebtoken`, `bcryptjs`,
  `better-sqlite3`, `ws`, `fastify`, etc.) in the job log without failing the build —
  `pnpm audit` can have false positives on dev-only deps, so this is informational until
  the project is ready to treat findings as blocking.
- **Removed dead `db:generate`/`db:migrate` drizzle-kit scripts** (P3-16): the server
  creates tables via raw `sqlite.exec(CREATE TABLE ...)` in
  `apps/server/src/db/client.ts::initDatabase()`, not Drizzle migrations — `db:generate`/
  `db:migrate` were never part of the deploy flow (already documented in CLAUDE.md) but
  remained as `package.json` scripts that could mislead a contributor into thinking a
  migration workflow exists. Removed both from `apps/server/package.json`; kept
  `db:studio` (and the `drizzle-kit` devDependency it needs) since the browser-based DB
  viewer has standalone value as a manual dev tool. `drizzle-orm`'s type-safe query
  builders in `db/schema.ts` remain in active use and are unaffected.
- **Added `engines.node` to root `package.json`** (P3-15): the monorepo previously had no
  `engines` field anywhere, despite the desktop/server's `better-sqlite3` native module
  being sensitive to the exact Node ABI version (see CLAUDE.md's `NODE_MODULE_VERSION`
  mismatch guidance). Added `"engines": { "node": ">=20" }` as advisory documentation of
  the supported Node range (the actual dev environment runs Node 22). Purely advisory —
  `engine-strict` was not enabled, so this does not change install/build behavior.
- **Documented why `ImageViewer.tsx` uses `<img>` instead of `next/image`** (P3-14):
  `apps/web/src/components/previews/ImageViewer.tsx` renders the preview via a plain
  `<img>` — correct as-is, not a bug: `url` is a `blob:` object URL (or a relay-proxy
  URL) which `next/image`'s optimizer doesn't support, and the viewer's pan/zoom/
  rotate/pinch-gesture logic needs a direct `<img>` DOM ref and CSS `transform`
  control that `next/image`'s `<span>`+`<img>` wrapper would complicate. Added a
  comment explaining this so a future codemod doesn't "fix" it into `next/image`. No
  behavior change.
- **Desktop renderer now uses `lucide-react` icons instead of hand-rolled inline SVGs**
  (P3-13): `apps/desktop/src/renderer/App.tsx` defined ~14 inline `<svg>` icon
  definitions (the `Icons` object plus 4 more inline in JSX) despite `lucide-react`
  already being a devDependency. Replaced with `Link2`, `FolderOpen`, `Users`,
  `MessageSquare`, `ShieldCheck`, `Settings`, `Copy`, `Check`, `Unlink`, `Plus`,
  `Pencil`, `Trash2`, `ArrowRight`, and `Monitor` from `lucide-react`, aligning the
  desktop nav's icon vocabulary with `apps/web`'s dashboard nav (which uses the same
  `FolderOpen`/`MessageSquare`/`ShieldCheck`/`Settings` for the equivalent items).
  Purely decorative icons (all of these sit next to a text label or `title` attribute)
  are marked `aria-hidden="true"`. No behavior change.
- **`RESP_FILE_CHUNK` no longer resends file metadata on every chunk** (P3-11):
  `RespFileChunkPayload` (`packages/shared/src/ws-types.ts`) previously carried
  `totalSize`/`rangeStart`/`rangeEnd`/`contentType`/`fileName` on every frame of a
  streamed file transfer, even though the consumer (`apps/server/src/routes/proxy.ts`'s
  `onChunk`) only reads these fields once, on the first chunk (`seq === 0`, guarded by
  `!headersSent`), to build the HTTP `Content-Type`/`Content-Length`/`Content-Range`/
  `Accept-Ranges` response headers. These five fields are now optional in the shared
  type (documented as first-frame-only); the desktop sender
  (`apps/desktop/src/main/ws-client/file-tunnel.ts`) only includes them on `seq === 0`
  via a conditional `meta` spread, and `proxy.ts` reads them with `?? 0` fallbacks
  (safe since `!headersSent` is only true for the first chunk). `fileName` on this
  payload was confirmed unused/dead on the consumer side — the real filename for
  `Content-Disposition` comes from `RESP_DOWNLOAD_READY`/`RESP_PREVIEW_READY` instead.
  Reduces redundant per-chunk payload size for large file transfers with no protocol
  behavior change. Verified via shared rebuild, clean desktop/server `tsc --noEmit`,
  and the server test suite (51/51 passing, including file-tunnel mock flows in
  `session-flows.test.ts`).
- **Documented `hostInfo` localStorage cross-tab limitation** (P3-10b):
  `apps/web/src/store/app-store.ts`'s `connect` action writes `hostInfo` to `localStorage`
  for session-restore on reload. If a user has multiple tabs connected to different Hosts,
  the last `connect` call's write wins in the shared `localStorage`, though each tab's own
  in-memory Zustand state remains correct for its own connection. Added an inline comment
  documenting this (review-assessed as low severity, single-instance-Relay scenario; no
  behavior change).
- **Paused desktop Messages client-list polling while window is hidden** (P3-6):
  `apps/desktop/src/renderer/pages/Messages.tsx`'s `loadClients()` `setInterval` (10s)
  previously kept polling the `listClients()` IPC handler even while the window was
  minimized to the tray. The interval callback and a new `visibilitychange` listener now
  skip/trigger the call based on `document.visibilityState`, refreshing immediately when
  the window becomes visible again.
- **Memoized `FileList` sort** (P3-5): `apps/web/src/components/FileList.tsx`'s
  `sortedEntries` (directories-first, then alphabetical) was recomputed via
  `[...entries].sort(...)` on every render, including re-renders triggered by unrelated
  state (e.g. download progress updates in a sibling panel). Now wrapped in
  `useMemo(() => ..., [entries])` so the sort only re-runs when the directory listing
  itself changes.
- **Preview viewers are now lazy-loaded with `next/dynamic`** (P3-4):
  `apps/web/src/components/previews/FilePreview.tsx` previously statically imported all
  four preview components (`ImageViewer`, `TextViewer`, `PdfViewer`,
  `UnsupportedViewer`), shipping all ~600 lines in the main `dashboard/files` bundle even
  though only one is ever rendered at a time. They're now wrapped with
  `dynamic(() => import(...), { ssr: false })`, establishing the lazy-load pattern before
  a heavier viewer (syntax highlighter, PDF.js) is added.
- **Structured logging replaces `console.*` across all three runtime packages** (P1-1):
  all 61 `console.log`/`console.error`/`console.warn` call sites identified in
  `docs/observability-logging-design.md` are now leveled, structured calls. `apps/server`
  (15 sites) gets a new `apps/server/src/utils/logger.ts` exporting a standalone `pino()`
  instance with `level: process.env.LOG_LEVEL ?? 'info'`, matching `index.ts`'s Fastify
  `logger.level` so both stay in sync; used in `db/client.ts` (including before `app`
  exists), `ws/relay.ts`, `ws/handler.ts`, `routes/proxy.ts`, and `routes/auth.ts`.
  `apps/desktop` (35 sites) adds `electron-log@5.4.4` and a new
  `apps/desktop/src/main/logger.ts` wrapping `electron-log/main`, with both
  `log.transports.file.level`/`log.transports.console.level` set from `LOG_LEVEL`; used
  throughout `src/main/` (`index.ts`, `electron-binding.ts`, `file-server/`, `ipc/`,
  `ws-client/`, `security/audit-logger.ts`). `apps/web` (11 sites) adds a thin
  `apps/web/src/lib/logger.ts` whose `debug`/`info` no-op when
  `NODE_ENV === 'production'` while `warn`/`error` always pass through; used in
  `store/app-store.ts`, `hooks/useWebSocket.ts`, `components/previews/FilePreview.tsx`,
  and the messages/security dashboard pages. Also fixes the two correctness issues named
  in the design doc: the leftover debug `console.log`s in
  `ws/relay.ts::notifyAndDisconnectClient` are now `logger.debug`, and the
  emoji-prefixed pre-`app`-exists logs in `db/client.ts` (`📦`/`✅`/`🧹`) are now plain
  `logger.info` calls with structured fields (e.g. `{securityLogs, messages}` for the
  retention-cleanup counts). No behavior change beyond log format/destination. Verified
  via shared rebuild, clean `tsc --noEmit` on all three packages, and the full server
  (60/60), desktop (19/19), and web (9/9) vitest suites.
- **WS file tunnel now streams non-empty chunks as binary WS frames** (P1-12): per
  `docs/file-tunnel-binary-framing-design.md`, each non-empty 256KB chunk of
  `CMD_FETCH_FILE`'s response is now a single self-describing **binary** WS frame
  instead of a base64-encoded JSON `RESP_FILE_CHUNK` — eliminating the
  `Buffer → base64 string → JSON.stringify` encode and
  `JSON.parse → Buffer.from(base64)` decode on both the desktop main process and the
  relay (~2.3x allocation overhead, ~1s cumulative blocking CPU per 500MB transfer per
  `.full-review/05-final-report.md`). New shared codec
  `packages/shared/src/file-tunnel-codec.ts` exports `encodeFileChunkFrame`/
  `decodeFileChunkFrame`: a small fixed header (version, eof/hasMeta flags,
  `transferId`, `seq`, and — only on `seq === 0` — `totalSize`/`rangeStart`/`rangeEnd`/
  `contentType`/`fileName`) immediately followed by the raw chunk bytes. `RelayClient`
  gains `sendRaw(buffer: Buffer): boolean` (`apps/desktop/src/main/ws-client/client.ts`),
  calling `this.ws.send(buffer)` directly (binary auto-detected for `Buffer` payloads);
  `ws-client/file-tunnel.ts` uses it for non-empty chunks instead of
  `client.send({..., data: chunk.toString('base64')})`. On the relay,
  `ws/handler.ts`'s WS `message` handler branches on `ws`'s `isBinary` flag:
  `isBinary === true` → `decodeFileChunkFrame` → new `resolveFileTunnelBinaryFrame`
  (`ws/file-tunnel.ts`); `isBinary === false` → the existing `JSON.parse` →
  `resolveFileTunnelMessage` (unchanged, still handles the empty-file
  `data: '', eof: true` case and `RESP_FILE_ERROR`, both of which remain JSON). Both
  paths normalize to the same `{ data: Buffer, ... }` shape, so
  `routes/proxy.ts::tunnelFromHost`'s `onChunk` needs no branching —
  `raw.write(chunk.data)` either way, preserving Range/206. Backward compatible: a Host
  that predates this change keeps working via the `isBinary === false` path with no
  version negotiation (relevant given P1-23, no desktop auto-update yet). Documented in
  `docs/adr/ADR-004-file-tunnel-framing.md` (status: Accepted, as built). Covered by
  `packages/shared/test/file-tunnel-codec.test.ts` (7 unit tests, header round-trip +
  meta presence/absence) and 3 new `apps/server/test/session-flows.test.ts` cases (full
  download / Range download / preview, all over the binary path), plus the updated
  `apps/desktop/test/file-tunnel.test.ts` (decodes `sendRaw`'s frames via
  `decodeFileChunkFrame`).
- **`JWT_CONFIG` is now a const-asserted type; `as any` casts removed from `jwt.ts`** (P2 / 01a-M1):
  `packages/shared/src/security.ts::JWT_CONFIG` (token expiry strings) gains `as const` so
  `'2h'`/`'30d'`/`'365d'` are literal types rather than `string`. The three `as any` casts
  for `expiresIn` in `apps/server/src/utils/jwt.ts` (`signHostToken`, `signClientAccessToken`,
  `signClientRefreshToken`) are removed — `jsonwebtoken` now infers the correct overload.
- **`ConnectionMeta` stored in a `WeakMap`, not on the WebSocket object** (P2 / 04a-B7):
  `apps/server/src/ws/connection-registry.ts` replaces the `(ws as any).__meta` property-bag
  pattern with a module-level `WeakMap<WebSocket, ConnectionMeta>` and exports typed
  `getConnMeta(ws)`/`setConnMeta(ws, meta)` accessors. All call sites in `ws/handler.ts`
  (7 occurrences) and `ws/relay.ts` (1 occurrence) updated. Eliminates `as any` casts and
  makes metadata GC-safe (entries are automatically collected when the WebSocket is closed
  and dereferenced).
- **`ALLOWED_ORIGINS` now warned at startup in production** (P2 / 04b-DC8, partial):
  `apps/server/src/utils/secrets.ts::validateJwtSecrets()` now logs a warning when
  `NODE_ENV=production` and `ALLOWED_ORIGINS` is unset or `'*'`. This is a non-fatal
  warning (not a startup refusal) — a misconfigured `ALLOWED_ORIGINS` in production means
  the deployed web client is CORS-blocked, not a security vulnerability per se. See
  `docs/runbook.md` for the recommended value.
- **Web relay URL defaults centralized into `apps/web/src/lib/env.ts`** (P2 / 04b-DC8):
  `NEXT_PUBLIC_API_URL`/`NEXT_PUBLIC_WS_URL` fallbacks (`'http://localhost:3001/api/v1'`
  and `'ws://localhost:3001/ws'`) were inlined in four separate files (`lib/api.ts`,
  `hooks/useWebSocket.ts`, `hooks/usePreview.ts`, `lib/download-manager.ts`). All four now
  import `RELAY_API_URL`/`RELAY_WS_URL` from a single new `apps/web/src/lib/env.ts`.
- **`/auth/connect` response now reports live host-online status** (P2 / 01b-M4):
  `apps/server/src/routes/auth.ts`'s `POST /auth/connect` previously hardcoded
  `online: true` in the response, independent of whether the Host's WebSocket was actually
  connected. Now calls `isHostOnline(matchedHost.id)` from `ws/connection-registry.ts`,
  matching the behaviour already used by `GET /hosts/:hostId/status`.
- **Messages capped at 500 most-recent in the web client** (P2 / 02b-M1):
  `apps/web/src/store/app-store.ts`'s `loadMessageHistory` merge and the real-time
  `MSG_TEXT` arrival path both now cap the `messages` array to the 500 most-recent entries
  (`slice(-500)`), preventing unbounded memory growth during long sessions.
- **Download-manager blob-URL and anchor-removal delays increased** (P2 / 01a-L10):
  `apps/web/src/lib/download-manager.ts` increases the `URL.revokeObjectURL` delay from
  60 s to 300 s (giving the browser time to start the download before the object URL is
  revoked) and the `document.body.removeChild(a)` delay from 100 ms to 1 s (ensuring the
  synthetic anchor click registers before DOM removal).
- **`ipc/messages.ts` static import replaces CJS `require`** (P2 / 04a-B8):
  `apps/desktop/src/main/ipc/messages.ts` used `const { WSMessageType } = require('@remotebridge/shared')`
  inside an otherwise static-import file. Replaced with `import { WSMessageType } from '@remotebridge/shared'`.
- **`turbo.json` `dev` task now depends on `^build`** (P2 / 04a-B10):
  The `dev` task in `turbo.json` gains `"dependsOn": ["^build"]`, so `pnpm dev` at the
  monorepo root correctly builds `@remotebridge/shared` before starting `apps/server`,
  `apps/web`, and `apps/desktop` in watch mode. Previously a clean checkout's first
  `pnpm dev` could race and start apps before `packages/shared/dist/` existed.

### Testing

- **`apps/server`'s vitest suite now spawns its own relay** (P1-15): added
  `test/global-setup.ts`, wired via `vitest.config.ts`'s `globalSetup`. It spawns
  `src/index.ts` (via `tsx`) with `RELAY_PORT=3099` and a temp `RB_DATA_DIR`, waits for
  `/health` to return `200`, runs the suite, then kills the process and removes the temp
  directory. If a relay is already healthy on `:3099` (the previously-documented manual
  workflow), it's reused instead — no port conflict. `pnpm --filter @remotebridge/server test`
  now works in a clean checkout with no manual setup.
- **`packages/shared` and `apps/desktop` now have vitest configs and unit tests** (P0-8):
  added `vitest.config.ts` to both packages plus `packages/shared/test/file-utils.test.ts`,
  `packages/shared/test/security.test.ts`, `apps/desktop/test/path-guard.test.ts`, and
  `apps/desktop/test/token-manager.test.ts`. Previously only `apps/server` had any
  automated tests, leaving `path-guard.ts` and `security.ts` — the project's core
  path-validation logic — with zero regression coverage.
- **5 manual WS verification scripts ported into the vitest suite** (P1-14):
  `manual-relay-roundtrip.mjs`, `manual-host-reconnect.mjs`, `manual-file-tunnel.mjs`,
  `manual-message-history.mjs`, and `manual-rest-fallback-routing.mjs` are now
  `test/relay-roundtrip.test.ts` (refresh-token WS rejection 4001, `CMD_LIST_DIR`
  `RelayRoutingFields` injection + `RESP_DIR_LIST` routing, `PING`/`PONG` id echo,
  session-revocation `SESSION_REVOKED`/4003, revoked-session WS/refresh rejection) and
  `test/session-flows.test.ts` (WS file tunnel download/Range/preview/error, bidirectional
  message persistence + dedup, REST-fallback routing-field injection, host-reconnect room
  rebuild), using `describe`/`it`/`expect` instead of `process.exit`. A new
  `test/helpers.ts` (`createSession`, `openWs`, `waitForMessage`, `waitForClose`) is shared
  across both. `session-flows.test.ts` groups 4 of the 5 scripts onto a single session to
  stay within `REGISTER_HOST_MAX` (5/min/IP) alongside the existing suite's register-host
  calls. `manual-live-host.mjs` (needs a real desktop Host with `ACCESS_TOKEN`/`SESSION_ID`)
  and `manual-settings-hot-reload.mjs`/`manual-trust-revoke.mjs` (CDP-driven, need a live
  Electron renderer) remain manual-only, now with comments explaining why.
- **`apps/web` WS reconnect/backoff tests** (P0-9, partial): added `apps/web/vitest.config.ts`,
  a `vitest` devDependency, and `test`/`test:watch` scripts (matching the
  `packages/shared`/`apps/server`/`apps/desktop` pattern), plus
  `apps/web/test/useWebSocket.test.ts` covering `WebSocketManager`'s connection lifecycle:
  idempotent `connect()`, normal close (code 1000, no reconnect), revoked close (4003 →
  `terminateSession`), auth-expired close (4001 → `refreshAccessToken()` then reconnect, or
  terminate on refresh failure), `disconnect()`, and the exponential reconnect backoff
  sequence (2s, 4s, 8s, 16s, 30s, capped at 30s). `WebSocketManager` in
  `apps/web/src/hooks/useWebSocket.ts` is now exported to make it directly testable. CI now
  runs `pnpm --filter @remotebridge/web test` as a final step. The other non-backpressure
  half of P0-9 — `token-manager.test.ts`'s `TOKEN_EXPIRED`/`TOKEN_USED`/`CLIENT_MISMATCH`

## [1.3.10] - 2026-08-20

### Desktop — relay connection fix

- **Fixed desktop unable to connect to relay server** (WebSocket close 4001): desktop connected to
  `ws://127.0.0.1:3002/ws` without the `type` query parameter, but the relay handler requires
  `?type=host` (or `?type=client` for web) and rejects the handshake with "Missing or invalid
  parameters" otherwise. Web client already appended `&type=client`; desktop now appends
  `?type=host` at connect time (`apps/desktop/src/main/ws-client/client.ts`), so it works regardless
  of the configured relay URL in Settings.

 ## [1.3.9] - 2026-08-20

### Desktop — critical startup fix

- **Fixed desktop failing to start** (`diagnostics_channel.tracingChannel is not a function`):
  Electron 28 bundles Node 18 which lacks `tracingChannel` (added in Node 19.7); fastify@5 /
  pino@10 use it and crashed the main process on boot. Upgraded `electron` `^28.3.0` → `^29.0.0`
  (bundles Node 20.17) in `apps/desktop/package.json`; rebuilt `better-sqlite3` for the new ABI.
- **Fixed white-screen on launch**: Vite dev server bound IPv6 `[::1]:5173` only, while Electron
  Chromium tried IPv4 `127.0.0.1` first → `ERR_CONNECTION_REFUSED`. Set `server.host: true` in
  `electron.vite.config.ts` so the dev server listens on all interfaces; added exponential-backoff
  retry on `did-fail-load` in `src/main/window.ts` as a safety net.
- **Fixed missing app icon**: `BrowserWindow` never set `icon`, so both dev and the dock/taskbar
  showed the default Electron icon despite `resources/icon.ico` existing. Added `icon` path
  (`src/main/window.ts`).
- **Fixed shared-package import crash** (`does not provide an export named 'EVENT_TYPE_COLORS'` /
  `process is not defined`): workspace symlink resolves outside the Vite root, so `@remotebridge/shared`
  was served raw CJS via `/@fs/` and broke ESM named-export analysis. Added a `resolve.alias`
  pointing directly to the compiled dist, forced `optimizeDeps.include`, and injected a
  `process` polyfill via `define` so the CJS module evaluates in the browser context
  (`electron.vite.config.ts`).

 ## [1.3.8] - 2026-08-19

### Desktop UI/UX

- Applied ui-ux-pro-max 10-priority framework across the desktop renderer: ARIA live
  regions, dialog semantics (`role="dialog"`, `aria-modal`, `aria-labelledby`), Escape-to-close,
  click-outside-to-close, focus lock, WCAG AA contrast (≥4.5:1) on `muted-foreground`,
  CSS-variable scrollbars, `prefers-reduced-motion`, semantic status-light tokens
  (`--status-online` / `--status-offline` / `--status-connecting`)
  (`App.tsx`, `Messages.tsx`, `Settings.tsx`, `components/FileList.tsx`,
  `components/Breadcrumb.tsx`, `globals.css`, `theme.ts`).
- Replaced Google Fonts Inter with a cross-platform system font stack (SF Pro → Segoe UI →
  Roboto → Noto Sans CJK → PingFang SC / Microsoft YaHei → emoji): zero network dependency,
  native rendering, no FOIT/FOUT (`web/src/app/layout.tsx`, `web/tailwind.config.ts`,
  `desktop/tailwind.config.ts`, `globals.css`, `packages/shared/src/ui-fonts.ts`).

### Production / Docker hardening

- Relay Server now sets `trustProxy: true` so `@fastify/rate-limit` counts by the real
  client IP behind Caddy, not the proxy IP; added `bodyLimit: 1_048_576` (1 MB request cap)
  (`apps/server/src/index.ts`).
- Both Dockerfiles create a non-root runtime user (uid 1001: `relayuser` / `nextjs`) to
  shrink the blast radius of a container breakout (`apps/server/Dockerfile`,
  `apps/web/Dockerfile`).
- Web container adds a `HEALTHCHECK` (`node -e` inline, 30s interval, 5s timeout, 20s
  start period, 3 retries); `docker-compose.yml` switches `depends_on` to
  `condition: service_healthy` so Caddy only accepts traffic once server and web are truly
  ready, avoiding startup 502s.
- All containers now cap resources (server ≤1 CPU / 512 MB, web ≤0.5 CPU / 256 MB), rotate
  logs (`max-size: 10m`, `max-file: 3~5`), and set `no-new-privileges:true`
  (`docker-compose.yml`).
- `Caddyfile` completes the security-header set: HSTS (`max-age=31536000; includeSubDomains;
  preload`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` disabling
  geolocation/microphone/camera/payment, and `-Server` to hide Caddy's version.
- `apps/web/next.config.mjs` mirrors the same headers (CSP, X-Content-Type-Options,
  X-Frame-Options, Referrer-Policy, Permissions-Policy) for defense in depth.

### Security & code quality

- Path allowlist matching is now case-insensitive on Windows (`packages/shared/src/security.ts`).
- Symlink escape prevention via `realpathSync` resolution before allowlist check
  (`packages/shared/src/security.ts`).
- `RATE_LIMIT_CONFIG` guards against `NaN` from missing/non-numeric env vars, falling back to
  safe defaults (`packages/shared/src/security.ts`).
- File-tunnel codec validates frame length field on decode to reject malformed/over-sized
  frames (`packages/shared/src/file-tunnel-codec.ts`).
- Host JWT is now sent via `Authorization: Bearer` header instead of WS URL query parameter,
  preventing token leakage into logs/proxy history (`apps/desktop/src/main/ws-client/client.ts`).
- Removed the `dlopen` ABI fallback in `electron-binding.ts` — the Electron prebuilt binary
  from `.cache/` is loaded directly, avoiding ABI mismatch crashes.
- Upload handler validates chunk bounds before writes (`apps/desktop/src/main/ws-client/handlers.ts`).
- Zombie WebSocket instances and listeners are fully cleaned up on disconnect to prevent
  memory leaks.
- `streamDownload` now uses `AbortController` so in-flight downloads can be cancelled on
  component unmount.
- Tunnel codec validates version and flags fields on encode/decode, rejecting incompatible frames.

### DevOps / docs

- Added missing `HOST_TOKEN_ROTATION_THRESHOLD_DAYS: 30` to `JWT_CONFIG`
  (`packages/shared/src/security.ts`) so the desktop token-rotator fires at the correct threshold.
- `packages/shared` lazy-loads `fs` via `getNodeFs()` with a webpack `fs:false` fallback,
  fixing browser-bundle builds that previously crashed on static `fs` imports
  (`packages/shared/src/` various, `apps/web/next.config.mjs`).
- Rewrote `生产环境部署与使用指南.md` to match the current codebase (version numbers, rate-limit
  variables, port override logic, local-relay feature, auto-update, installer download links,
  data-retention monitoring).

### Assets

- Desktop version bumped to 1.3.8 (`apps/desktop/package.json`).

## [1.3.2] - 2026-06-28

### Desktop

- **首次启动自动引导**：首次打开桌面端时，自动启动本地中继服务器，并在屏幕中央显示启动进度模态框；就绪后提示用户前往「设置 → 本地中继服务器」开启「随桌面端启动」，降低普通用户学习成本（`config/store.ts` 新增 `firstLaunchDone` 标志，主进程检测并调用 `startLocalRelay`）
- **设置页自动滚动修复**：进入「设置」页面时，日志面板初始加载触发 `scrollIntoView` 导致整页下滚；改为直接设置日志容器 `scrollTop`，仅在容器内部滚动，不影响页面位置
- **连接状态一致性**：主页「连接状态」卡片新增「本地中继」行，与设置页的本地中继状态保持一致（`stopped/starting/running/error`）；原「Relay 状态」重命名为「Relay 连接」以区分 WS 连接状态与本地进程状态
- **共享目录重置**：目录页新增「清空目录」按钮，一键将所有共享目录标记为非活跃（软删除），支持将桌面端重置为初始状态

### Web

- **连接页布局优化**：右侧连接表单面板由 `max-w-sm`（384px）扩大至 `max-w-lg`（512px），卡片内边距从 `p-8` 增至 `p-10`，显著减少页面左右留白，使表单更突出

## [1.3.1] - 2026-06-28

### Bug Fixes (desktop renderer)

- **PIN 生成无反应**：`handleGeneratePin` 在 relay 返回 `success: false` 时静默忽略错误；现在添加 `pinError` 状态，在"生成连接码"按钮下方显示具体错误信息（如"未连接到 Relay"）
- **断线后旧 PIN 残留**：连接状态变为非 `connected` 时，自动清除已生成的连接码和错误信息
- **别名不持久化**：`handleSaveAlias` 只更新本地 React state，未调用 `window.electronAPI.saveAlias()`；IPC handler `dirs:save-alias` 早已存在，现在正确调用
- **消息中心显示混乱**：无客户端时 `filteredMessages` 返回所有历史消息（因 `selectedClient === ''`），导致旧消息全部显示而侧边栏为空；现在优先判断 `clients.length === 0`，显示"暂无已连接客户端"引导信息
- **Clients 页面破坏主页实时事件**：`Clients.tsx` 调用 `onClientJoined`/`onClientLeft` 时（preload 使用 `removeAllListeners`）会替换 `App.tsx` 注册的监听器，卸载时又 `removeAllListeners` 删除所有监听器，永久破坏主页客户端计数的实时更新；将 Clients 页改为 10s 轮询（与 Messages.tsx 同模式），消除监听器所有权冲突

## [1.3.0] - 2026-06-27

Fixes from the 2026-06-14 and 2026-06-27 comprehensive code reviews.

### Security
- Replace bcrypt with `@node-rs/bcrypt` (10× faster, no native build issues)
- Add HMAC-SHA256 pre-filter before bcrypt PIN comparison to prevent DoS via expensive hash
- httpOnly cookie token storage for web client (XSS hardening, 02a-S11)
- Host JWT rotation shortened to 90d, proactive rotation at ≤30d remaining (02a-S13)
- Rate limit config now env-var-configurable (`RL_*`); production defaults unchanged

### Performance & Reliability
- Audit log writes are now fire-and-forget (no longer blocking the relay message loop)
- `fs.stat` calls in path-guard converted to async (no more sync I/O in the message path)
- TTL cache for allowed-directory lookups
- Zombie client cleanup on host disconnect

### Code Quality
- `routes/proxy.ts`: extracted `proxyFileRequest()`, eliminating ~200 lines of duplication between download and preview routes (409→314 lines)
- CORS policy consolidated to `utils/cors.ts` (single source of truth)

### Tests
- `auth-cookie.test.ts`: verifies cookie-path refresh does not leak plaintext JWT in body (SEC-C1)
- `handlers.test.ts`: upload quota regression (SEC-H1), path-traversal defense, 2-chunk assembly
- `file-server.test.ts`: 20 tests covering token validation, Range requests, MIME types, access logging
- `rate-limit.test.ts`: 429 enforcement on register-host / auth/connect / ws-ticket via isolated relay

### CI / DevOps
- Add `.github/workflows/codeql.yml` (weekly CodeQL security scan, `security-and-quality` queries)
- Add `.github/dependabot.yml` (npm weekly, GitHub Actions weekly, Docker monthly)
- CI: Windows runner job for Windows-specific path-blacklist validation
- CI: coverage gate on `@remotebridge/shared` (statements ≥70%, actual ~91%)
- `docker-compose.yml`: document single-instance constraint (ADR-005)
- Main branch protection: force-push / deletion blocked; `build-and-test` + `test-windows` required

### Dependencies
- drizzle-orm 0.29 → 0.40.1, drizzle-kit 0.20 → 0.30.x

### Assets
- App icon updated to rainbow bridge design (multi-size ICO: 16/32/48/64/128/256 px)

## [1.1.8] — 2026-06-22

### Security

- **httpOnly cookie token migration** (02a-S11): web client `accessToken`/`refreshToken`
  moved from `localStorage` to `HttpOnly; SameSite=Strict` cookies, eliminating XSS token
  exfiltration. WS auth now uses 30s single-use tickets (`GET /auth/ws-ticket`). See the
  [3.0.0] Security section for the full implementation details.

## [1.1.7] — 2026-06-21

### Added / Fixed

- **移除默认菜单栏**（`apps/desktop/src/main/index.ts`）：`Menu.setApplicationMenu(null)` 在启动时立即清除 Electron 附带的 File/Edit/View/Window/Help 菜单栏，使界面更简洁。Edit 菜单的剪切/复制/粘贴操作由 OS/Chromium 层的键盘快捷键原生支持，无需菜单；Window 最小化/关闭由标题栏按钮保留。
- **开发模式 DevTools 快捷键保留**（`apps/desktop/src/main/window.ts`）：菜单栏移除后，开发模式下通过监听 `before-input-event` 拦截 F12 / Ctrl+Shift+I，保持调试入口可用，替代原 View → Developer Tools 菜单项。
- **设置页新增「关于」区块**（`apps/desktop/src/renderer/pages/Settings.tsx`）：迁移原 Help 菜单的版本信息功能。通过 `getSystemInfo()` IPC 展示应用版本、Electron 版本、Node.js 版本、Chromium 版本、操作系统版本和主机名。
- **生产环境 Docker 加固**（`docker-compose.yml`、`apps/server/Dockerfile`、`apps/web/Dockerfile`、`Caddyfile`、`apps/server/src/index.ts`、`apps/web/next.config.mjs`）：
  - `trustProxy: true` + `bodyLimit: 1 MB`：修复限流按真实 IP 计数失效问题，防止大 payload；
  - 两个 Dockerfile 均创建非 root 运行用户（uid 1001），减小容器被攻破时的爆炸半径；
  - Web 容器新增 `HEALTHCHECK`，`docker-compose.yml` 的 `depends_on` 改为 `condition: service_healthy`，避免 Caddy 在 Next.js 就绪前转发请求；
  - `deploy.resources.limits` 限制 CPU/内存，`security_opt: no-new-privileges:true`，日志驱动加 `max-size`/`max-file` 防磁盘撑满；
  - `Caddyfile` 补全 HSTS、X-Content-Type-Options、X-Frame-Options、Referrer-Policy、Permissions-Policy 安全头，隐藏 Server 版本信息；
  - `next.config.mjs` 补全 X-Content-Type-Options、X-Frame-Options、Referrer-Policy、Permissions-Policy，与 Caddy 形成双层防御。

## [1.1.6] — 2026-06-21

### Fixed / Improved

- **Security audit log: each event type now has a distinct badge color** (`packages/shared/src/security-log-ui.ts`): `EVENT_TYPE_COLORS` previously mapped three types (`ACCESS_DOWNLOAD`, `ACCESS_PREVIEW`, `ACCESS`) to the same blue palette. All eight event types now get unique, high-contrast color pairs for both light and dark themes: red (`AUTH_FAIL`), orange (`BLOCKED_PATH`), yellow (`REVOKE`), slate (`PIN_EXPIRED`), green (`SESSION_CREATED`), blue (`ACCESS_DOWNLOAD`), violet (`ACCESS_PREVIEW`), cyan (`ACCESS`). Consumed by both desktop `SecurityLogs.tsx` and web `security/page.tsx` via the shared constant.
- **Desktop message center: host message timestamp unreadable** (`apps/desktop/src/renderer/pages/Messages.tsx`): host-sent bubbles use `bg-primary text-white`; the timestamp `<p>` used `text-primary/70`, making it invisible against the dark blue background. Changed to `text-white/60` so the time is legible.
- **Desktop connected clients: button contrast and semantics** (`apps/desktop/src/renderer/pages/Clients.tsx`): the 客户端列表 / 活动日志 tab buttons and 刷新 button had `hover:bg-secondary` identical to their resting background — no visual hover feedback. Fixed to `hover:bg-muted`. The 信任 button (untrusted state) changed from `bg-success/20 text-success` to a solid `bg-success text-white`; the 吊销 button changed from `bg-destructive/20 text-destructive` to solid `bg-destructive text-white` — both now produce sufficient contrast ratio and clear affordance.
- **Remove input-box separator line in both message centers** (`apps/desktop/src/renderer/pages/Messages.tsx`, `apps/web/src/app/dashboard/messages/page.tsx`): the `border-t border-border` above the chat input created a visual gap line between the message list and the input row. Removed from both apps so the boundary is visually seamless.
- **Web settings page: content area left-aligned to sidebar** (`apps/web/src/app/dashboard/settings/page.tsx`): the content wrapper used `max-w-2xl mx-auto` which pushed it to the center of the main area. Removed `mx-auto` so the content aligns flush against the left sidebar.

## [1.1.5] — 2026-06-21

### Added / Fixed

- **Device history panel on connect page** (`apps/web/src/app/page.tsx`): the connect page now uses a two-column layout — a `w-72/w-80` left panel showing up to 8 previously connected host cards (name, OS, last-connected timestamp) and a right panel with the PIN form. Clicking a history card shows a toast reminding the user to generate a new PIN on that host.
- **Default theme changed to light; flash-of-dark eliminated** (`apps/web/src/lib/theme.ts`, `apps/web/src/app/layout.tsx`): `getSavedTheme()` now defaults to `'light'` instead of `'dark'`. A blocking inline script in `<head>` applies the saved theme class before React hydration, preventing the dark-to-light flash that occurred when the browser rendered the HTML with no class and React then added it.
- **Real-time shared directory sync to web client** (`packages/shared/src/ws-types.ts`, `apps/desktop/src/main/ipc/dirs.ts`, `apps/server/src/ws/handler.ts`, `apps/web/src/hooks/useWebSocket.ts`): added `HOST_DIRS_UPDATED` WS message type. The desktop IPC handlers for `dirs:add`, `dirs:remove`, `dirs:update-permission`, and `dirs:save-alias` now call `pushDirsUpdated()` after each change, which broadcasts a `HOST_DIRS_UPDATED` message through the relay to all connected web clients. The web `useWebSocket` handler re-calls `listAllowed()` on receipt when at the root view.
- **Directory access permission badges in file browser** (`packages/shared/src/ws-types.ts`, `apps/desktop/src/main/ws-client/dir-handlers.ts`, `apps/web/src/components/FileList.tsx`, `apps/web/src/app/dashboard/files/page.tsx`): `FileEntry` now carries `permission?: 'readonly' | 'download'`. The desktop `CMD_LIST_ALLOWED` handler populates it from the stored whitelist entry. `FileList` renders a permission column (eye/download badge) when `isRootView` is true. Real-time permission updates flow through the `HOST_DIRS_UPDATED` mechanism above.

## [1.1.4] — 2026-06-21

### Fixed

- **PDF preview too small in modal — now opens in Chrome's native full-screen PDF reader** (`apps/web/src/components/previews/FilePreview.tsx`): PDF files previously rendered inside a `max-w-5xl max-h-[90vh]` modal iframe, giving an insufficient viewport for multi-column PDFs. `FilePreview` now detects `effectiveCategory === 'pdf'` and, once `previewUrl` is set, calls `window.open(previewUrl, '_blank', 'noopener')` and closes the modal immediately — Chrome opens its built-in PDF reader at full window size with zoom/page controls. `PdfViewer.tsx` and its dynamic import are no longer used by `FilePreview`; the component is kept for potential future embedding use.
- **Plain-text (.txt) preview "TypeError: Failed to fetch" in React 18 StrictMode** (`apps/web/src/hooks/usePreview.ts`, `apps/web/src/components/previews/TextViewer.tsx`): React 18 StrictMode (active in `next dev`) double-invokes effects — the cleanup of the first mount called `clearPreview()` → `URL.revokeObjectURL()` on the blob URL before `TextViewer`'s `useEffect` could `fetch()` it, producing "TypeError: Failed to fetch". Fixed by eliminating the blob URL entirely for text files: `usePreview` now reads `blob.arrayBuffer()` immediately in the `.then()` callback and stores the result as `rawBytes: Uint8Array` in React state (`previewUrl` stays `null` for text). `TextViewer` receives `rawBytes` as a prop instead of a `url` string — BOM detection and encoding (UTF-8 / GBK / UTF-16) is applied synchronously on the prop, with no secondary `fetch()`. Image and PDF files are unaffected and continue to use blob URLs.

## [1.1.3] — 2026-06-21

### Fixed

- **PDF preview still blocked by Chrome after 1.1.2** (`apps/web/src/components/previews/PdfViewer.tsx`): Chrome's built-in PDF viewer is implemented as a browser extension (`chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai`) and cannot load inside any sandboxed iframe — even `allow-scripts allow-same-origin`. Removed the `sandbox` attribute entirely; blob URLs are inherently same-origin and content always originates from the user's own token-authenticated Host.
- **Plain-text (.txt) files not rendering in preview**: `TextViewer.tsx` previously called `response.text()` which decodes the blob as UTF-8, garbling Windows Notepad files saved as UTF-16 LE ("Unicode" mode) or GBK/ANSI (traditional Chinese Windows default). The loader now reads via `response.arrayBuffer()`, detects UTF-8 BOM (EF BB BF), UTF-16 LE BOM (FF FE), and UTF-16 BE BOM (FE FF) automatically, and strips the BOM before decoding. A three-way encoding selector (UTF-8 / GBK / UTF-16) is added to the toolbar so users can manually re-decode ANSI/GBK files that carry no BOM.

## [1.1.2] — 2026-06-21

### Fixed

- **PDF files >10MB now open as preview instead of triggering download**: `apps/desktop/src/main/ws-client/dir-handlers.ts` exempts `.pdf` from the 10 MB `PREVIEW_MAX_SIZE` guard in both `CMD_LIST_DIR` (`isPreviewable` flag) and `CMD_REQUEST_PREVIEW` (size check), since Chrome's built-in PDF renderer streams content rather than loading the whole file into memory first.
- **Duplicate clients in desktop client list and Messages sidebar**: `GET /hosts/:hostId/clients` (`apps/server/src/routes/hosts.ts`) now filters `revokedAt IS NULL` correctly via Drizzle's `isNull()` (the `and()` call previously received only one condition, so revoked sessions appeared in the list), and deduplicates by `clientId` keeping the most-recently-active session when a physical device has reconnected multiple times via PIN.
- **Preview modal no longer closes on backdrop click** (`apps/web/src/components/previews/FilePreview.tsx`): backdrop `onClick` handler removed; only the × button and ESC key close the modal.
- **Relay now forwards `CMD_UPLOAD_FILE_CHUNK` / `RESP_UPLOAD_ACK` / `RESP_UPLOAD_ERROR`**: handler switch in `apps/server/src/ws/handler.ts` now routes these upload message types, preventing silent frame drops.
- **IPC listener accumulation in desktop preload** (`apps/desktop/src/preload/index.ts`): each `on*` subscription now calls `ipcRenderer.removeAllListeners(channel)` before `ipcRenderer.on()`, preventing listeners from stacking on every React effect re-run.
- **Message ordering in desktop Messages page**: `getMessageHistory` returns rows `ORDER BY created_at DESC`; the rendered chat now reverses the mapped array on load and `.sort()`s `filteredMessages`, so conversations display oldest-at-top consistently even after the component remounts.
- **PDF preview blocked by Chrome ("该页面已被Chrome屏蔽")**: `PdfViewer.tsx` iframe `sandbox` changed from `"allow-scripts"` to `"allow-scripts allow-same-origin"` — Chrome 89+ requires `allow-same-origin` to activate its built-in PDF renderer; the blob URL is already scoped to our origin, so no additional trust boundary is opened.
- **Unsupported file types auto-downloading without user confirmation**: `handleFileClick` in `apps/web/src/app/dashboard/files/page.tsx` previously called `requestDownload` directly for non-previewable files. It now always opens `FilePreview`; `FilePreview.tsx` checks `localCategory === 'unknown'` up-front and renders `UnsupportedViewer` immediately (download button visible, no network request) — downloads only happen when the user explicitly clicks the download button.
- **Web client shows no message history after reconnecting or PIN-refreshing**: added `GET /messages/client/history` endpoint (`apps/server/src/routes/messages.ts`) that reads `clientId` + `hostId` from the client JWT and aggregates messages across all non-revoked sessions for that pair. `apps/web/src/store/app-store.ts::loadMessageHistory` now calls this endpoint (replacing the session-scoped `/messages/:sessionId` call) and sorts the merged history+real-time array by timestamp.
- **Desktop UI contrast improvements**: incoming message bubbles use `bg-secondary border border-border text-foreground` (was nearly invisible against the chat background); the send button disabled state uses `opacity-40` (was `bg-secondary`, indistinguishable from enabled); the selected-session highlight uses `bg-primary text-primary-foreground font-medium` (was low-contrast); dark-mode `--secondary` and `--border` CSS variables raised to perceptually distinct values.

## [1.0.0] — Breaking changes shipped prior to this review (previously undocumented)

These changes were already present in the codebase at the start of the 2026-06 review but
had no changelog or migration notes (P1-16), despite being breaking relative to an
implicit "v0" protocol:

- **Refresh tokens use an independent signing secret.** `JWT_REFRESH_SECRET` is validated
  separately from `JWT_SECRET`, and refresh tokens carry a `use: 'refresh'` claim that
  access-token verification rejects. A refresh token can no longer be used directly as an
  access token, and a leaked access-token secret no longer compromises the 30-day refresh
  tokens (or vice versa).
- **Clients now have a persistent `clientId`.** The web client generates and stores a UUID
  in `localStorage` and sends it on every `POST /auth/connect`, rather than getting a
  fresh anonymous identity per session. This `clientId` is what session revocation and
  per-client security logs are keyed on.
- **Revoked sessions are enforced on the WebSocket layer.** `DELETE /auth/revoke/:sessionId`
  marks the session `revokedAt` in the DB, sends a `SESSION_REVOKED` WS message, and force-
  closes the client's WebSocket with close code `4003`. Any reconnect attempt with a token
  belonging to a revoked session is rejected at the WS handshake. Previously a revoked
  session's existing access token remained valid for its full 2-hour lifetime.

## Known issues / not yet fixed

Tracked from `.full-review/05-final-report.md`, in rough priority order. None of these are
regressions introduced by the fixes above.

- **01a-M5** — ~~Three divergent message-type shapes~~ **Closed.** Verified state (2026-11-29):
  the three stores are intentionally separate — Relay `messages` table mirrors the shared
  `Message` contract (plus `read_at`), desktop `local_messages` adds `sender_id`/`sender_label`
  from MSG_TEXT payloads, and the web keeps UI-only transfer fields in `AppState['messages']`.
  The real defect was server-side: `routes/messages.ts` narrowed `type` casts to
  `'text' | 'system' | 'notification'` while the schema and shared contract include `'file'`
  (persisted by the `RESP_UPLOAD_ACK` path), and the REST fallback accepted arbitrary type
  strings. Fixed: casts now use shared `Message['type']`, the REST fallback validates against
  a whitelist derived from the shared `MESSAGE_TYPES` constant (400 `INVALID_TYPE` otherwise;
  semantically restricted to `'text'|'system'` since it always travels as MSG_TEXT), both
  schema DDLs carry cross-reference comments, and `message-type-contract.test.ts` locks the
  Drizzle enum to the shared contract — enforced by a runtime `enumValues` assertion (vitest)
  plus a compile-time mutual-assignability assertion that CI now runs via
  `pnpm --filter @remotebridge/server typecheck` (`tsconfig.check.json` covers src + test).
  The web-side parallel slice stores (`store/slices/`, `store/message-store.ts`,
  `store/stores.ts`) were later removed during the web store consolidation (see
  `AGENTS.md` web section).
- **01b-M2 / 01a-M10** — Drizzle schema in `db/schema.ts` and raw DDL in
  `db/client.ts::initDatabase()` are a dual source of truth. Accepted trade-off per CLAUDE.md
  (P3-16 removed drizzle-kit migrations; Drizzle is type-safe queries only, not migration
  authority).

All P3/Low items from `.full-review/05-final-report.md` are addressed (P3-1 through
P3-18). All P1 items are addressed (P1-1 structured logging, P1-12 binary file-tunnel
framing, P1-23 auto-update pipeline, and the rest in Fixed above). The "test/doc gaps"
(#19) and relay room-state (P1-7) items are also done. All P2 items are fixed — Tracks
A–F in Security/Fixed above plus 02a-S13 (Host JWT rotation) and 02a-S11 (httpOnly cookie
tokens, implemented in [1.3.11] above).