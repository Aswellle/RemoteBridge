import { describe, expect, it } from 'vitest';
import { isTrustedProxyAddress } from '../src/utils/trust-proxy';
import { authOrIpRateLimitKey } from '../src/utils/rate-limit-key';

describe('isTrustedProxyAddress', () => {
  it('信任回环与私网代理地址', () => {
    expect(isTrustedProxyAddress('127.0.0.1')).toBe(true);
    expect(isTrustedProxyAddress('::1')).toBe(true);
    expect(isTrustedProxyAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isTrustedProxyAddress('10.0.0.5')).toBe(true);
    expect(isTrustedProxyAddress('172.18.0.2')).toBe(true);
    expect(isTrustedProxyAddress('192.168.1.10')).toBe(true);
    expect(isTrustedProxyAddress('fd12:3456::1')).toBe(true);
    expect(isTrustedProxyAddress('fe80::1')).toBe(true);
  });

  it('不信任公网地址与非法输入', () => {
    expect(isTrustedProxyAddress('8.8.8.8')).toBe(false);
    expect(isTrustedProxyAddress('172.32.0.1')).toBe(false);
    expect(isTrustedProxyAddress('2001:db8::1')).toBe(false);
    expect(isTrustedProxyAddress('')).toBe(false);
    expect(isTrustedProxyAddress(undefined)).toBe(false);
  });
});

describe('authOrIpRateLimitKey', () => {
  const req = (headers: Record<string, string>, ip = '203.0.113.9') =>
    ({ headers, ip }) as any;

  it('优先按 Bearer token 哈希隔离，且不暴露明文', () => {
    const key = authOrIpRateLimitKey(req({ authorization: 'Bearer token-a' }));
    expect(key.startsWith('tok:')).toBe(true);
    expect(key).not.toContain('token-a');
    expect(authOrIpRateLimitKey(req({ authorization: 'Bearer token-a' }))).toBe(key);
    expect(authOrIpRateLimitKey(req({ authorization: 'Bearer token-b' }))).not.toBe(key);
  });

  it('回退到 rb_access cookie 令牌', () => {
    const key = authOrIpRateLimitKey(req({ cookie: 'foo=1; rb_access=cookie-token; bar=2' }));
    expect(key.startsWith('tok:')).toBe(true);
    expect(key).not.toContain('cookie-token');
  });

  it('未携带令牌时按 IP 计数', () => {
    expect(authOrIpRateLimitKey(req({}))).toBe('ip:203.0.113.9');
  });
});
