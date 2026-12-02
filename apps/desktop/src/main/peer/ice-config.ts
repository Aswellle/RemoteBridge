/**
 * Host-side ICE 配置（M3：STUN-only 开发模式）。
 *
 * 默认不配置任何 ICE server，只用 host candidates（同机/同网可用）。
 * 公网 STUN 通过 RTC_STUN_URLS 显式提供（逗号分隔）。TURN 短时凭证在 M6 接入，
 * 这里不读取长期 TURN secret，也不写死任何公共服务器。
 */

export type IceTransportPolicy = 'all' | 'relay';

export interface RtcIceConfig {
  /** node-datachannel 接受 stun:/stuns: URL 字符串 */
  iceServers: string[];
  iceTransportPolicy: IceTransportPolicy;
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

export function getRtcIceConfig(env: NodeJS.ProcessEnv = process.env): RtcIceConfig {
  return {
    iceServers: parseStunUrls(env.RTC_STUN_URLS),
    iceTransportPolicy: env.RTC_ICE_POLICY === 'relay' ? 'relay' : 'all',
  };
}
