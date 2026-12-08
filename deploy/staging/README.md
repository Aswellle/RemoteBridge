# RemoteBridge Connect — staging

> 默认使用**非官方临时 staging 域名** `connect.staging.localhost`，仅用于验证
> 零部署体验；也可通过 `CONNECT_DOMAIN` 部署到真实域名。正式上线必须由运维
> 提供域名、DNS、TLS 与云环境；不得把本目录的域名/证书宣传为官方服务。

## 1. 组成

- `caddy`：TLS + 反向代理 `https://${CONNECT_DOMAIN}` →
  `/api/*`、`/ws*` 到 server，其余到 web；
- `server`：单实例 Relay（RTC signaling、TURN 凭证、会话/流量限额）；
- `web`：Next.js Web 客户端（构建期注入 `CONNECT_DOMAIN` 对应的 API/WS 地址）；
- `coturn`：STUN/TURN，使用与 server 相同的 `TURN_SHARED_SECRET`。

默认站点域名是 `connect.staging.localhost`：`*.localhost` 由系统/浏览器解析到
`127.0.0.1`，无需修改 DNS，Caddy 会自动使用内部 CA。真实域名通过
`CONNECT_DOMAIN` 注入，Caddy 会自动申请 ACME 证书；Caddyfile 中不要再写
`tls internal`。

## 2. 启动

```sh
cd deploy/staging
cp .env.example .env
# 填写 CONNECT_DOMAIN、JWT_SECRET / JWT_REFRESH_SECRET / TURN_SHARED_SECRET
docker compose up -d --build
```

本地 staging 信任 Caddy 内部 CA：

- Caddy 根证书在 `caddy-data` volume 的 `pki/authorities/local/root.crt`；
- 或在启动 Desktop/Chrome 时临时信任该证书。

### 2.1 真实域名部署

1. DNS：`connect.example.com`（以及可选的 `turn.example.com`）A 记录指向云主机
   公网 IP；确认解析生效。
2. 安全组和主机防火墙放行：80/tcp、443/tcp、3478/udp、3478/tcp、以及
   `TURN_MIN_PORT`–`TURN_MAX_PORT` 的 UDP 范围。
3. `.env` 至少修改：

```dotenv
CONNECT_DOMAIN=connect.example.com
CONNECT_WEB_ORIGIN=https://connect.example.com
TURN_REALM=connect.example.com
# 1:1 NAT 云主机填公网 IPv4；公网 IP 直接在网卡上可留空
TURN_EXTERNAL_IP=203.0.113.10
ICE_STUN_URLS=stun:turn.example.com:3478
ICE_TURN_URLS=turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp
```

4. 重建并启动：

```sh
docker compose up -d --build
```

`NEXT_PUBLIC_API_URL` / `NEXT_PUBLIC_WS_URL` 是构建期变量；修改
`CONNECT_DOMAIN` 后必须重建 `web`，只重启不会生效。relay 端口范围应不小于
预期的并发 allocation 数。

### 2.2 无域名的 IP 部署（境内未备案主机）

域名解析到中国大陆主机必须完成 ICP 备案，换端口不能规避。没有域名时用
**公网 IP + 非标准端口 + Caddy 内部 CA**：

1. 只放行 8443/tcp、3478/udp、3478/tcp、`TURN_MIN_PORT`–`TURN_MAX_PORT`/udp，
   **不要放行 80/443**。
2. `.env`：

```dotenv
CONNECT_DOMAIN=203.0.113.10:8443
CONNECT_WEB_ORIGIN=https://203.0.113.10:8443
CONNECT_HTTP_PORT=127.0.0.1:8080   # 容器内 80 只绑回环，不对外开放
CONNECT_HTTPS_PORT=8443
CONNECT_SNI=203.0.113.10           # 见下方说明，IP 部署必填
TURN_REALM=remotebridge.staging
TURN_EXTERNAL_IP=203.0.113.10
ICE_STUN_URLS=stun:203.0.113.10:3478
ICE_TURN_URLS=turn:203.0.113.10:3478?transport=udp,turn:203.0.113.10:3478?transport=tcp
```

   `CONNECT_SNI` 是必需的：浏览器和 curl 访问 IP 字面量时按 RFC 6066 不发 SNI，
   Caddy 拿不到 SNI 就选不出证书，TLS 握手会直接以 `internal_error` 失败。
   Caddyfile 里的 `default_sni` 用它兜底。

3. `docker compose up -d --build`。Caddy 发现站点地址是 IP，自动用内部 CA
   签发带 IP SAN 的证书，不会尝试 ACME。
4. 导出根证书并让客户端信任：

```sh
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ./root.crt
```

- Windows：管理员执行 `certutil -addstore -f Root root.crt`
- macOS：`sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain root.crt`
- Linux：复制到 `/usr/local/share/ca-certificates/` 后 `sudo update-ca-certificates`
- Node/Desktop：`NODE_EXTRA_CA_CERTS=/path/root.crt`

5. 远程冒烟：

```sh
SMOKE_BASE_URL=https://203.0.113.10:8443 \
SMOKE_CA_CERT=./root.crt \
node scripts/staging-connect-smoke.cjs
```

`SMOKE_CA_CERT` 让 Node 侧（HTTP 与 WSS）校验证书链；Chromium 读系统信任库，
装好根证书后无需额外参数。确实无法安装证书时才用
`SMOKE_BROWSER_IGNORE_HTTPS=1`，那会放弃浏览器侧校验。

内部 CA 证书有效期较短，Caddy 会自动续期；客户端信任的是根证书，无需重装。

6. TURN 连通性自检（在服务器上，用 coturn 自带的客户端）：

```sh
cd deploy/staging
SECRET=$(grep '^TURN_SHARED_SECRET=' .env | cut -d= -f2)
EXP=$(( $(date +%s) + 900 ))
U="$EXP:rb:host:selftest"
P=$(printf '%s' "$U" | openssl dgst -sha1 -hmac "$SECRET" -binary | base64)
docker compose exec coturn turnutils_uclient -u "$U" -w "$P" -p 3478 -y <公网IP>
```

预期看到 `Total lost packets 0` 和毫秒级 RTT。把 `EXP` 改成过去的时间（如
`$(( $(date +%s) - 60 ))`）必须失败（`Cannot complete Allocation`），否则
`TURN_SHARED_SECRET` 没有真正生效。

注意 `TURN_DENY_PRIVATE_PEERS=1`（默认）会拒绝对端为私网/回环地址的测试；用
`turnutils_uclient` 自检时对端是服务器自己，需要临时设为 `0`，验证完再改回 `1`。
生产部署保持 `1`。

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

真实域名部署时，把上面三处地址替换为 `https://connect.example.com/api/v1`、
`wss://connect.example.com/ws`、`https://connect.example.com`。Connect 地址由
这些环境变量固定，设置页不能把 Connect 指向任意 URL。

## 4. 隐私与 P2P 提示

- Web：`https://${CONNECT_DOMAIN}/privacy`；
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

`-k` 仅用于本地 staging 的内部 CA；真实域名使用 ACME 证书，去掉 `-k` 并确认
证书链有效。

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

1. Web 打开 `https://${CONNECT_DOMAIN}` 并完成 PIN 连接；
2. 文件下载/上传成功，TransferCenter 显示实际路径（P2P / P2P·TURN / 中继）；
3. `ICE_POLICY=relay` 时禁用直连仍可经 TURN 传输；TURN 不可达时自动回退 WSS；
4. 匿名/过期 TURN 凭证被拒绝（见 `deploy/coturn/README.md`）；
5. 会话数超过限额返回 `SESSION_LIMIT_EXCEEDED`；
6. `/health` 与 `/api/v1/metrics/rtc` 可观测路径分布与 TURN 字节。

本地默认冒烟（自启 server/web/coturn + 自签名代理）：

```sh
node scripts/staging-connect-smoke.cjs
```

对已部署站点执行远程冒烟（不启动本地栈，校验真实证书链）：

```sh
SMOKE_BASE_URL=https://connect.example.com node scripts/staging-connect-smoke.cjs
# 该站点尚未配置 TURN 时跳过 TURN 断言
SMOKE_EXPECT_TURN=0 SMOKE_BASE_URL=https://connect.example.com \
  node scripts/staging-connect-smoke.cjs
```

跨网络验收需在两个不同出口网络分别运行 Desktop Host 与浏览器 Client，完成
PIN 连接、大文件上传/下载、TURN-only 与关闭 RTC 后的回退检查。
