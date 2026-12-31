import net from 'node:net';

/**
 * 仅信任来自回环/私网地址的反向代理（Caddy、Docker 网桥、本机进程）写入的
 * X-Forwarded-For。直接暴露在公网时，远端公网 IP 不在信任范围，
 * request.ip 仍取 socket 地址，避免客户端伪造 XFF 绕过限流/审计 IP。
 */
function isPrivateIPv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

export function isTrustedProxyAddress(address: string | undefined): boolean {
  if (!address) return false;
  let addr = address.trim();
  // IPv4-mapped IPv6（Node 双栈 socket 常见形式）
  if (addr.toLowerCase().startsWith('::ffff:')) {
    addr = addr.slice(7);
  }
  if (net.isIPv4(addr)) return isPrivateIPv4(addr);
  const lower = addr.toLowerCase();
  if (lower === '::1') return true;
  // IPv6 链路本地（fe80::/10）与唯一本地地址（fc00::/7）
  if (/^fe[89ab][0-9a-f]:/.test(lower)) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true;
  return false;
}
