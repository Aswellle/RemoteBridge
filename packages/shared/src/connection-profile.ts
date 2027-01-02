/**
 * ConnectionProfile：把“连接到哪个服务”与“文件走哪条传输路径”拆成两个维度。
 *
 * - mode 描述控制面来源：本地内置 Relay / 用户自托管 Relay / 官方 Connect；
 * - transferPolicy 描述文件数据路径偏好：未来 auto（P2P 优先）、relay-only、
 *   legacy-ws。当前未部署 RTC 与官方 Connect，默认只能使用 legacy-ws。
 *
 * 本文件只定义跨端类型；URL 迁移与校验由 Desktop 配置层实现。
 */

/**
 * local：内置 Relay；custom：用户自托管；connect：RemoteBridge Connect。
 * `cloud` 是 M1–M6 的旧名称，读取时归一化为 `connect`，新代码不要再写入。
 */
export type ConnectionMode = 'local' | 'custom' | 'connect' | 'cloud';

export type TransferPolicy = 'auto' | 'relay-only' | 'legacy-ws';

/**
 * 是否为本机回环主机名（渲染层与主进程共用同一口径）。
 * 仅接受 127.0.0.1 / localhost / ::1（含 URL.hostname 的 [::1] 形式），不接受 127.* 其他地址。
 */
export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

export interface ConnectionProfile {
  mode: ConnectionMode;
  /** REST API 基址，例如 http(s)://host/api/v1 */
  apiUrl: string;
  /** WebSocket 地址，例如 ws(s)://host/ws */
  wsUrl: string;
  /** 可选的 Web 客户端 Origin（用于展示/诊断，不参与鉴权） */
  webOrigin?: string;
  transferPolicy: TransferPolicy;
  /** RTC 能力开关；未部署信令/TURN 时必须为 false */
  rtcEnabled: boolean;
}
