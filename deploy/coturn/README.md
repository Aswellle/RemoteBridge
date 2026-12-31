# coturn staging 部署与验证

用于验证 M6 的 TURN 兜底路径。生产环境必须按本清单重新验证，并固定镜像
digest、使用独立密钥与防火墙策略。

## 1. 部署

```sh
cd deploy/coturn
cp .env.example .env
# 编辑 .env：
#   TURN_REALM=你的域名
#   TURN_EXTERNAL_IP=公网 IP（NAT 后部署必填）
#   TURN_SHARED_SECRET 由 `openssl rand -base64 48` 生成
docker compose up -d
```

- **Linux 生产主机**：使用 host 网络覆盖，让 relay 端口直接绑定主机：

  ```sh
  docker compose -f docker-compose.host.yml up -d
  ```

- **Windows / macOS Docker Desktop 本地 staging**（host 网络不可用，使用端口映射）：

  ```dotenv
  TURN_REALM=remotebridge.local
  TURN_EXTERNAL_IP=127.0.0.1   # 同机测试；跨机 staging 填宿主机 LAN/公网 IP
  TURN_DENY_PRIVATE_PEERS=0    # 同机 loopback 测试必须关闭；公网保持 1
  ```

  端口映射覆盖 `3478/udp+tcp` 与整个 relay 范围；客户端访问
  `turn:127.0.0.1:3478?transport=udp`。跨机测试时把 `127.0.0.1` 换成
  宿主机可达地址，并把 `TURN_EXTERNAL_IP` 设为同一地址。

Server 端使用同一个 secret 与对外 URL：

```dotenv
ICE_STUN_URLS=stun:turn.example.com:3478
ICE_TURN_URLS=turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp,turns:turn.example.com:5349?transport=tcp
TURN_SHARED_SECRET=<与 coturn 一致>
TURN_CREDENTIAL_TTL_SECONDS=600
ICE_POLICY=all   # 需要强制 TURN 时可设 relay（必须已配置 TURN，否则 fail-closed）
```

Cloud 防火墙/安全组只放行：

- `3478/udp`、`3478/tcp`
- `5349/tcp`（启用 TLS 时）
- `49160-49200/udp`（与 `TURN_MIN_PORT`/`TURN_MAX_PORT` 一致）

不要放行 coturn CLI 端口；不要配置 `no-auth`。

## 2. 验证短时凭证

1. 用 Host JWT 请求 Server：

```sh
curl -s http://127.0.0.1:3002/api/v1/network/ice-config \
  -H "Authorization: Bearer $HOST_JWT"
```

响应中的 TURN 条目包含 `username`/`credential`，`expiresAt` 为 TTL 结束时间。
注意：`username` 形如 `<expiry>:rb:<role>:<hash>`，不含 clientId。

2. 用 coturn 自带客户端验证凭证可用：

```sh
turnutils_uclient -u "$TURN_USERNAME" -w "$TURN_CREDENTIAL" \
  -p 3478 -y turn.example.com
```

3. 匿名必须失败：

```sh
turnutils_uclient -p 3478 -y turn.example.com
# 预期：allocation 被拒绝（401/438）
```

4. 过期凭证必须失败：

- 将 `TURN_CREDENTIAL_TTL_SECONDS` 临时设为 60；
- 获取一份凭证，等待 >60 秒；
- 再次用 `turnutils_uclient`，预期拒绝；
- 恢复 TTL。

## 3. 配额与成本

coturn 配置由 `entrypoint.sh` 生成：

| 变量 | 作用 |
|---|---|
| `TURN_TOTAL_QUOTA` | 全机并发 allocation 上限 |
| `TURN_USER_QUOTA` | 单用户并发 allocation 上限 |
| `TURN_MAX_BPS` | 单用户带宽上限（bytes/s，0=不限） |
| `TURN_BPS_CAPACITY` | 全机带宽容量（bytes/s，0=不限） |
| `TURN_DENY_PRIVATE_PEERS` | 默认 1，拒绝 RFC1918/环回 peer |
| `TURN_ALLOW_OWN_PEER_IP` | 默认 0；bridge 网络部署设为 1，放行 coturn 自身容器 IP，使同一 TURN 上两端都为 relay 候选时也能 hairpin 中继（host 网络部署不要开启） |

Server 侧另有签发配额：

- `TURN_CREDENTIAL_MAX_PER_HOUR`（默认 30/身份/小时）
- `TURN_CREDENTIAL_GLOBAL_MAX_PER_MINUTE`（默认 120/分钟）

## 4. 监控

Server 聚合指标（Host JWT）：

```sh
curl -s http://127.0.0.1:3002/api/v1/metrics/rtc \
  -H "Authorization: Bearer $HOST_JWT"
```

关注：

- `connections.byPath.turn.count` / `turnSharePct`
- `connections.failurePct`
- `connections.byPath.turn.bytesSent/bytesReceived`
- `turn.credentialsIssued` 与 `deniedIdentity` / `deniedGlobal`
- `iceConfig.unavailable` / `rateLimited`
- `fallbackReasons`（P2P 失败后回退 WSS 的原因分布）

`/health` 的 `rtc` 字段提供精简视图。日志告警阈值：

- `RTC_FAILURE_ALERT_PCT`（默认 50，样本 ≥20 时触发）
- `RTC_TURN_DAILY_BYTES_ALERT`（默认 0 关闭；按日 UTC 字节预算）

coturn 自身：

- allocation 数：`turnutils_uclient` 压测或 coturn 日志中的 allocation 事件；
- CPU/内存/端口耗尽：主机监控；
- 流量：网卡计数或云厂商流量账单；
- 失败率：coturn 日志 4xx（401/403/438）比例。

## 5. 网络受限场景

- 禁用 UDP：使用 `?transport=tcp` 的 TURN URL 或 `turns:`；
- 完全禁止直连：Server `ICE_POLICY=relay`，Browser/Host 只用 relay candidates；
- TURN 也不可达：P2P 放弃，文件传输继续走 Legacy WSS（不丢请求）。

## 6. 受限网络下的本地镜像

Docker Hub 不可达时，可用 Debian 的 coturn 包构建等价镜像（版本以发行版为准）：

```sh
docker build -t coturn/coturn:4.6.3 - <<'EOF'
FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends coturn ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENTRYPOINT ["/usr/bin/turnserver"]
EOF
```

构建后 `docker compose up -d` 会优先使用本地镜像。生产仍应固定官方镜像
digest 并复验 release notes；本地构建仅用于 staging 排障。

## 7. 限制

- 本目录是 staging 编排示例，不含真实域名/证书/公网地址；
- 生产必须固定 coturn 镜像 digest，并复核 release notes；
- 多实例 TURN/区域选路属 M8。
