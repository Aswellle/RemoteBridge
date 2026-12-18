/**
 * REST API 类型定义
 * RemoteBridge 服务器接口类型
 */

// ===== 通用响应格式 =====
export interface ApiResponse<T = unknown> {
  success: boolean;
  data: T | null;
  error: ApiError | null;
  timestamp: number;
}

export interface ApiError {
  code: string;
  message: string;
  details?: unknown;
}

// ===== 认证模块 =====
export interface RegisterHostRequest {
  name: string;
  os: string;
  version: string;
}

export interface RegisterHostResponse {
  hostId: string;
  secret: string;
}

export interface GeneratePinRequest {
  expiresIn: number;
}

export interface GeneratePinResponse {
  pin: string;
  expiresAt: number;
}

export interface ConnectRequest {
  pin: string;
  clientId: string;
  clientLabel: string;
}

export interface ConnectResponse {
  sessionId: string;
  hostInfo: HostInfo;
}

export interface RefreshRequest {
  refreshToken: string;
}

export interface RefreshResponse {
  accessToken: string;
}

// ===== 主机信息 =====
export interface HostInfo {
  hostId: string;
  name: string;
  os: string;
  online: boolean;
  lastSeen?: number;
  version?: string;
}

// ===== 客户端信息 =====
export interface ClientInfo {
  clientId: string;
  /** 该客户端当前活跃会话的 sessionId —— 吊销（DELETE /auth/revoke/:sessionId）必须用它，不是 clientId */
  sessionId: string;
  label: string;
  lastSeenAt: number;
  isTrusted: boolean;
  online: boolean;
  /**
   * 客户端自报的软件版本（Web 端握手时通过 `&ver=` 上报）。
   * 仅在线期间可获取（内存态），离线客户端与旧版客户端为 undefined。
   */
  version?: string;
  revokedAt?: number;
}

// ===== 会话信息 =====
export interface SessionInfo {
  id: string;
  hostId: string;
  clientId: string;
  clientLabel?: string;
  createdAt: number;
  lastActiveAt?: number;
  revokedAt?: number;
}

// ===== 消息 =====
/**
 * 消息持久化契约。`type` 枚举是三端（Relay `messages` 表、桌面端 `local_messages`
 * 表、Web 端 AppState['messages']）的对齐基准：任何一端新增/删除取值都必须同步
 * 这里，否则历史拉取的类型窄化 cast 会静默放行未知值（已知问题 01a-M5）。
 */
export interface Message {
  id: string;
  sessionId: string;
  direction: 'host_to_client' | 'client_to_host';
  content: string;
  type: 'text' | 'system' | 'notification' | 'file';
  createdAt: number;
  readAt?: number;
  /**
   * 会话内单调序号（outbox cursor）。
   *
   * 由 Relay 落库时分配，接收端按 `seq > cursor` 增量拉取，避免重复或漏拉。
   * 历史遗留行（迁移前写入）没有该字段，拉取时按 createdAt 排序作为兼容路径。
   */
  seq?: number;
  /** 服务端落库时间（毫秒）；缺省时按 createdAt 秒级换算 */
  acceptedAt?: number;
}

/**
 * 消息类型的唯一运行时来源（与 `Message['type']` 同步）。Relay 的 POST 白名单、
 * 防漂移测试和各端都应从这里导入，而不是各自复制一份联合。
 */
export const MESSAGE_TYPES = ['text', 'system', 'notification', 'file'] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

// 类型层面锁定：Message['type'] 与 MESSAGE_TYPES 必须一致（任何一端单独改即编译失败）
const _messageTypeAlignment: MessageType[] = ['text', 'system', 'notification', 'file'] satisfies Message['type'][];
void _messageTypeAlignment;

// ===== 共享目录 =====
export interface AllowedDirectory {
  id: number;
  path: string;
  label?: string;
  permission: 'readonly' | 'download';
  recursive: boolean;
  isActive: boolean;
  createdAt: number;
  updatedAt: number;
}

// ===== 下载令牌 =====
export interface DownloadToken {
  token: string;
  filePath: string;
  clientId: string;
  createdAt: number;
  expiresAt: number;
  usedAt?: number;
  downloadCount: number;
}

// ===== 安全日志 =====
export interface SecurityLog {
  id: string;
  hostId?: string;
  clientId?: string;
  eventType: 'AUTH_FAIL' | 'BLOCKED_PATH' | 'REVOKE' | 'PIN_EXPIRED' | 'SESSION_CREATED' | 'ACCESS_DOWNLOAD' | 'ACCESS_PREVIEW' | 'ACCESS';
  detail?: string;
  ipAddress?: string;
  createdAt: number;
}

// ===== 访问日志 =====
export interface AccessLog {
  id: number;
  clientId: string;
  action: 'LIST_DIR' | 'LIST_ALLOWED' | 'DOWNLOAD' | 'PREVIEW' | 'TUNNEL_FETCH';
  path?: string;
  status: 'OK' | 'BLOCKED' | 'ERROR';
  createdAt: number;
}

// ===== RTC ICE 配置（短时 TURN 凭证） =====
export interface IceServerConfig {
  urls: string[];
  /** TURN 短时凭证；STUN 条目不带 */
  username?: string;
  credential?: string;
}

export interface IceConfigData {
  iceServers: IceServerConfig[];
  /** 凭证过期时间（epoch ms）；无 TURN 时为 0 */
  expiresAt: number;
  policy: 'all' | 'relay';
  /** 本次响应是否包含 TURN 服务器 */
  turnEnabled: boolean;
  /** 凭证 TTL（秒），无 TURN 时为 0 */
  ttlSeconds: number;
  /** 多地区 TURN 选中的区域 id（仅配置 TURN_REGIONS 时返回） */
  region?: string;
  /**
   * 服务端配置的全部 TURN 区域 id（仅配置 TURN_REGIONS 时返回）。
   * 客户端在某区域持续连不通时可据此切换，而不是只能等人工改配置。
   */
  availableRegions?: string[];
  /**
   * 服务端灰度结论：false 表示本会话不应启用 P2P，客户端应直接留在
   * Legacy WSS。缺省（未配置灰度）视为允许，保持旧客户端行为不变。
   */
  p2pEnabled?: boolean;
  /** 灰度命中时的 cohort 标签，用于日志与指标聚合 */
  cohort?: string;
}
