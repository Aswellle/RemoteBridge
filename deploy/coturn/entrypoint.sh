#!/bin/sh
# 从环境变量生成 coturn 配置并启动。
#
# 关键安全项：
# - 只启用 lt-cred-mech + use-auth-secret（REST 短时凭证），绝不 no-auth；
# - 长期 shared secret 只在此容器的环境变量中；
# - total-quota / user-quota / max-bps / bps-capacity 限制滥用；
# - 默认拒绝 RFC1918/链路本地 peer，避免 TURN 被用来访问内网。
set -eu

: "${TURN_REALM:?TURN_REALM is required}"
: "${TURN_SHARED_SECRET:?TURN_SHARED_SECRET is required}"
if [ "${#TURN_SHARED_SECRET}" -lt 32 ]; then
  echo "TURN_SHARED_SECRET must be at least 32 characters" >&2
  exit 1
fi

# 写 /tmp 以兼容以非 root 用户运行的 coturn 镜像
CONF=/tmp/turnserver.conf
{
  echo "realm=${TURN_REALM}"
  echo "use-auth-secret"
  echo "static-auth-secret=${TURN_SHARED_SECRET}"
  echo "fingerprint"
  # use-auth-secret 覆盖长期用户名/密码机制；不要同时启用 lt-cred-mech
  echo "stale-nonce=600"
  echo "no-cli"
  echo "listening-port=3478"
  echo "min-port=${TURN_MIN_PORT:-49160}"
  echo "max-port=${TURN_MAX_PORT:-49200}"
  echo "total-quota=${TURN_TOTAL_QUOTA:-1000}"
  echo "user-quota=${TURN_USER_QUOTA:-10}"
  if [ -n "${TURN_MAX_BPS:-0}" ] && [ "${TURN_MAX_BPS:-0}" != "0" ]; then
    echo "max-bps=${TURN_MAX_BPS}"
  fi
  if [ -n "${TURN_BPS_CAPACITY:-0}" ] && [ "${TURN_BPS_CAPACITY:-0}" != "0" ]; then
    echo "bps-capacity=${TURN_BPS_CAPACITY}"
  fi
  if [ -n "${TURN_EXTERNAL_IP:-}" ]; then
    echo "external-ip=${TURN_EXTERNAL_IP}"
  fi
  if [ "${TURN_DENY_PRIVATE_PEERS:-1}" = "1" ]; then
    echo "denied-peer-ip=10.0.0.0-10.255.255.255"
    echo "denied-peer-ip=172.16.0.0-172.31.255.255"
    echo "denied-peer-ip=192.168.0.0-192.168.255.255"
    echo "denied-peer-ip=169.254.0.0-169.254.255.255"
    echo "denied-peer-ip=127.0.0.0-127.255.255.255"
    echo "denied-peer-ip=::1"
    echo "denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"
    echo "denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff"
    # 同一台 coturn 上的两个 allocation 互相中继（hairpin relay）时，coturn 看到的
    # peer 是自身的内网地址（容器内 172.x），会被上面的私网拒绝规则挡掉。
    # 仅在 bridge 网络部署（coturn 独占容器 IP）显式设置 TURN_ALLOW_OWN_PEER_IP=1 时，
    # 放行 coturn 自身的非回环 IPv4；host 网络部署不要开启，避免放行宿主机私网地址。
    if [ "${TURN_ALLOW_OWN_PEER_IP:-0}" = "1" ] && [ -n "${TURN_EXTERNAL_IP:-}" ]; then
      for own_ip in $(hostname -i 2>/dev/null || true); do
        case "$own_ip" in
          127.*|*:*|'') ;;
          *) echo "allowed-peer-ip=${own_ip}" ;;
        esac
      done
    fi
  fi
  # TLS 仅在证书存在时启用
  if [ -f "${TURN_CERT_DIR:-/etc/coturn/certs}/turn.crt" ] && [ -f "${TURN_CERT_DIR:-/etc/coturn/certs}/turn.key" ]; then
    echo "tls-listening-port=5349"
    echo "cert=${TURN_CERT_DIR:-/etc/coturn/certs}/turn.crt"
    echo "pkey=${TURN_CERT_DIR:-/etc/coturn/certs}/turn.key"
  fi
  echo "log-file=stdout"
  echo "simple-log"
  if [ "${TURN_VERBOSE:-0}" = "1" ]; then
    echo "verbose"
  fi
} > "$CONF"

# 只打印非敏感配置摘要
echo "coturn starting: realm=${TURN_REALM} ports=3478/udp+tcp relay=${TURN_MIN_PORT:-49160}-${TURN_MAX_PORT:-49200} quota=${TURN_TOTAL_QUOTA:-1000}/${TURN_USER_QUOTA:-10}"
exec turnserver -c "$CONF"
