/**
 * Host-side ICE 配置
 *
 * 三种来源（优先级从高到低）：
 * 1. Server `GET /network/ice-config` 下发的短时 TURN 凭证（M6 主路径）；
 * 2. `RTC_STUN_URLS` / `RTC_TURN_URLS` + `RTC_TURN_USERNAME` / `RTC_TURN_PASSWORD`
 *    的静态配置（仅用于本地/staging 排障，长期 TURN secret 永不进客户端）；
 * 3. 无配置：只用 host candidates（同机/同网可用）。
 *
 * 长期 TURN shared secret 只存在于 Server/Coturn；Desktop 只持有短时凭证。
 */

export type IceTransportPolicy = 'all' | 'relay';

export type NodeRelayType = 'TurnUdp' | 'TurnTcp' | 'TurnTls';

/** node-datachannel IceServer 结构（结构化 TURN） */
export interface NativeTurnServer {
  hostname: string;
  port: number;
  username?: string;
  password?: string;
  relayType?: NodeRelayType;
}

export type NativeIceServer = string | NativeTurnServer;

export interface RtcIceConfig {
  /** node-datachannel 接受 stun: URL 字符串或结构化 TURN server */
  iceServers: NativeIceServer[];
  iceTransportPolicy: IceTransportPolicy;
}

const STUN_URL = /^stuns?:[^\s,]+$/i;
const TURN_URL = /^turns?:[^\s,]+$/i;
const DEFAULT_TURN_PORT = 3478;
const DEFAULT_TURNS_PORT = 5349;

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

function splitList(raw: string | undefined | null): string[] {
  if (!raw) return [];
  return raw.split(',').map((part) => part.trim()).filter(Boolean);
}

/**
 * 解析 turn:/turns: URL 为 node-datachannel 结构化服务器。
 * 支持 `turn:host:3478?transport=udp|tcp` 与 IPv6 `turn:[::1]:3478`。
 */
export function parseTurnServer(
  raw: string,
  username?: string,
  password?: string,
): NativeTurnServer | null {
  if (!TURN_URL.test(raw)) return null;
  const secure = raw.toLowerCase().startsWith('turns:');
  const withoutScheme = raw.slice(raw.indexOf(':') + 1);
  const [authority, query = ''] = withoutScheme.split('?', 2);
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(authority);
  if (!match) return null;
  const hostname = match[1].replace(/^\[|\]$/g, '');
  if (!hostname) return null;
  const port = match[2] ? Number(match[2]) : (secure ? DEFAULT_TURNS_PORT : DEFAULT_TURN_PORT);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) return null;

  const params = new URLSearchParams(query);
  const transport = params.get('transport')?.toLowerCase();
  let relayType: NodeRelayType;
  if (secure) {
    // turns: 只支持 TLS 上的 TURN
    relayType = 'TurnTls';
  } else if (transport === 'tcp') {
    relayType = 'TurnTcp';
  } else {
    relayType = 'TurnUdp';
  }

  return {
    hostname,
    port,
    relayType,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
}

export function getRtcIceConfig(env: NodeJS.ProcessEnv = process.env): RtcIceConfig {
  const iceServers: NativeIceServer[] = parseStunUrls(env.RTC_STUN_URLS);
  const username = env.RTC_TURN_USERNAME;
  const password = env.RTC_TURN_PASSWORD;
  for (const url of splitList(env.RTC_TURN_URLS)) {
    const server = parseTurnServer(url, username, password);
    if (server) iceServers.push(server);
  }
  return {
    iceServers,
    iceTransportPolicy: env.RTC_ICE_POLICY === 'relay' ? 'relay' : 'all',
  };
}

export interface IceConfigApiData {
  iceServers: Array<{
    urls: string[];
    username?: string;
    credential?: string;
  }>;
  policy: 'all' | 'relay';
}

/** 把 Server 下发的 ICE 配置转为 node-datachannel 结构；未知 URL 直接丢弃。 */
export function buildRtcIceConfigFromApi(
  data: IceConfigApiData,
  env: NodeJS.ProcessEnv = process.env,
): RtcIceConfig {
  const seen = new Set<string>();
  const iceServers: NativeIceServer[] = [];
  for (const server of data.iceServers) {
    for (const url of server.urls) {
      if (seen.has(url)) continue;
      seen.add(url);
      if (STUN_URL.test(url)) {
        iceServers.push(url);
        continue;
      }
      const turn = parseTurnServer(url, server.username, server.credential);
      if (turn) iceServers.push(turn);
    }
  }
  // 本地环境变量可以额外补充 STUN；不会覆盖/放松 Server 的 relay policy
  for (const url of parseStunUrls(env.RTC_STUN_URLS)) {
    if (!seen.has(url)) {
      seen.add(url);
      iceServers.push(url);
    }
  }
  const envRelay = env.RTC_ICE_POLICY === 'relay';
  return {
    iceServers,
    iceTransportPolicy: data.policy === 'relay' || envRelay ? 'relay' : 'all',
  };
}

export function hasTurnServer(config: RtcIceConfig): boolean {
  return config.iceServers.some((server) => typeof server !== 'string');
}

/** relay-only 但没有 TURN 时必须 fail-closed，交由 Legacy WS 回退。 */
export function isIceConfigUsable(config: RtcIceConfig): boolean {
  return config.iceTransportPolicy !== 'relay' || hasTurnServer(config);
}
