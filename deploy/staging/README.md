# RemoteBridge Connect — 临时 staging

> 本目录使用**非官方临时 staging 域名** `connect.staging.localhost`，仅用于
> 验证零部署体验。正式上线必须由运维替换为真实域名、DNS、TLS 与云环境；
> 不得把本目录的域名/证书宣传为官方服务。

## 1. 组成

- `caddy`：TLS + 反向代理 `https://connect.staging.localhost` →
  `/api/*`、`/ws*` 到 server，其余到 web；
- `server`：单实例 Relay（RTC signaling、TURN 凭证、会话/流量限额）；
- `web`：Next.js Web 客户端（构建期注入 staging API/WS 地址）；
- `coturn`：STUN/TURN，使用与 server 相同的 `TURN_SHARED_SECRET`。

`*.localhost` 由系统/浏览器解析到 `127.0.0.1`，无需修改 DNS；TLS 使用 Caddy
内部 CA。非 localhost 的真实 staging 需要实际 DNS 与证书。

## 2. 启动

```sh
cd deploy/staging
cp .env.example .env
# 填写 JWT_SECRET / JWT_REFRESH_SECRET / TURN_SHARED_SECRET
docker compose up -d --build
```

信任 Caddy 内部 CA（仅本地 staging）：

- Caddy 根证书在 `caddy-data` volume 的 `pki/authorities/local/root.crt`；
- 或在启动 Desktop/Chrome 时临时信任该证书；
- 生产域名请删除 Caddyfile 中的 `tls internal` 并使用 ACME。

## 3. Desktop Connect 配置

打包或启动 Desktop 时设置：

```dotenv
REMOTEBRIDGE_CONNECT_API_URL=https://connect.staging.localhost/api/v1
REMOTEBRIDGE_CONNECT_WS_URL=wss://connect.staging.localhost/ws
REMOTEBRIDGE_CONNECT_WEB_ORIGIN=https://connect.staging.localhost
RB_DEFAULT_CONNECT_PROFILE=1
RB_RTC_ENABLED=1
```

- `RB_DEFAULT_CONNECT_PROFILE=1`：全新安装默认选中 RemoteBridge Connect；
  已有用户只要保存过自定义 Relay 地址，迁移时不会被重置。
- 设置页可切换 本机 / RemoteBridge Connect / 自托管，以及 自动 / 仅中继 /
  Legacy WS 传输策略。
- `RB_RTC_ENABLED=0` 可让该安装始终走 Legacy WSS。

## 4. 隐私与 P2P 提示

- Web：`https://connect.staging.localhost/privacy`；
- Desktop 设置页连接区域有 P2P IP 暴露提示，可选择“仅中继”；
- 服务端只聚合路径/字节/失败率，不记录文件名、路径、IP、SDP/candidate。

## 5. 限额与滥用防护

- `CONNECT_MAX_ACTIVE_SESSIONS_PER_HOST`（默认 20）；
- `CONNECT_MAX_ACTIVE_SESSIONS_PER_CLIENT`（默认 5）；
- 认证/连接速率限制沿用 server 的 `RATE_LIMIT_*` / `RL_*`；
- TURN：短时凭证 + `TURN_CREDENTIAL_MAX_PER_HOUR` +
  coturn `TOTAL_QUOTA`/`USER_QUOTA`/带宽上限；
- 上传：单文件 100 MB、并发/配额限制、会话吊销立即停止传输。

## 6. 监控、灰度与回滚

监控：

```sh
curl -k https://connect.staging.localhost/health
curl -k https://connect.staging.localhost/api/v1/metrics/rtc \
  -H "Authorization: Bearer $HOST_JWT"
```

关注 `connections.byPath`、`turnSharePct`、`failurePct`、`turn.bytesToday`、
`iceConfig.unavailable`、`fallbackReasons`。

灰度/回滚开关（无需改代码）：

| 目标 | 操作 |
|---|---|
| 关闭 P2P（全员 WSS） | server `RTC_SIGNALING_ENABLED=false`；web 重建时 `NEXT_PUBLIC_RTC_ENABLED=false`；Desktop `RB_RTC_ENABLED=0` |
| 仅 TURN（不使用直连） | server `ICE_POLICY=relay`（需 TURN 已配置） |
| 关闭 Connect 默认 | 移除 `RB_DEFAULT_CONNECT_PROFILE=1`，已有用户仍保留已保存 profile |
| 单用户回退 | Desktop 设置页切换到“本机/自托管” |
| 服务整体回退 | 停止 staging compose，Desktop 切回自托管；数据在 `server-data` volume |

## 7. 验收检查

1. Web 打开 `https://connect.staging.localhost` 并完成 PIN 连接；
2. 文件下载/上传成功，TransferCenter 显示实际路径（P2P / P2P·TURN / 中继）；
3. `ICE_POLICY=relay` 时禁用直连仍可经 TURN 传输；TURN 不可达时自动回退 WSS；
4. 匿名/过期 TURN 凭证被拒绝（见 `deploy/coturn/README.md`）；
5. 会话数超过限额返回 `SESSION_LIMIT_EXCEEDED`；
6. `/health` 与 `/api/v1/metrics/rtc` 可观测路径分布与 TURN 字节。
