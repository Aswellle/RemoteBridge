/**
 * Browser ICE 配置（M3：STUN-only 开发模式）。
 *
 * 默认不配置 ICE server，只用 host candidates。STUN 通过构建期
 * NEXT_PUBLIC_RTC_STUN_URLS 提供（逗号分隔）；TURN 短时凭证在 M6 接入，
 * 这里不读取长期 secret，也不写死公共服务器地址。
 */

export interface BrowserIceConfigResult {
  iceServers: RTCIceServer[];
  iceTransportPolicy?: RTCIceTransportPolicy;
}

const STUN_URL = /^stuns?:[^\s,]+$/i;

export function parseStunUrls(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const part of raw.split(',')) {
    const url = part.trim();
    if (!url || !STUN_URL.test(url) || seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

export function buildBrowserIceConfig(
  rawUrls?: string | null,
  rawPolicy?: string | null,
): BrowserIceConfigResult {
  const urls = parseStunUrls(rawUrls);
  return {
    iceServers: urls.length > 0 ? [{ urls }] : [],
    ...(rawPolicy === 'relay' ? { iceTransportPolicy: 'relay' as const } : {}),
  };
}

export function getBrowserIceConfig(): BrowserIceConfigResult {
  return buildBrowserIceConfig(
    process.env.NEXT_PUBLIC_RTC_STUN_URLS,
    process.env.NEXT_PUBLIC_RTC_ICE_POLICY,
  );
}
