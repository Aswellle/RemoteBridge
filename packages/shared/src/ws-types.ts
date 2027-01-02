/**
 * WebSocket 消息类型定义
 * RemoteBridge 通信协议核心
 */

import type { FileCategory } from './file-utils';

// ===== 消息类型枚举 =====
export enum WSMessageType {
  // 连接管理
  PING = 'PING',
  PONG = 'PONG',
  CLIENT_JOINED = 'CLIENT_JOINED',
  CLIENT_LEFT = 'CLIENT_LEFT',
  HOST_ONLINE = 'HOST_ONLINE',
  HOST_OFFLINE = 'HOST_OFFLINE',
  SESSION_REVOKED = 'SESSION_REVOKED',

  // 目录操作
  CMD_LIST_DIR = 'CMD_LIST_DIR',
  RESP_DIR_LIST = 'RESP_DIR_LIST',
  RESP_DIR_ERROR = 'RESP_DIR_ERROR',
  CMD_LIST_ALLOWED = 'CMD_LIST_ALLOWED',

  // 文件预览
  CMD_REQUEST_PREVIEW = 'CMD_REQUEST_PREVIEW',
  RESP_PREVIEW_READY = 'RESP_PREVIEW_READY',
  RESP_PREVIEW_ERROR = 'RESP_PREVIEW_ERROR',

  // 文件下载
  CMD_REQUEST_DOWNLOAD = 'CMD_REQUEST_DOWNLOAD',
  RESP_DOWNLOAD_READY = 'RESP_DOWNLOAD_READY',
  RESP_DOWNLOAD_ERROR = 'RESP_DOWNLOAD_ERROR',

  // 文件隧道（Relay 代理 ↔ Host，不经过 Client）
  // Host 的本地文件服务器只监听 127.0.0.1，Relay 跨 NAT 无法直接 HTTP 拉取，
  // 文件内容必须借道 Host 已建立的出站 WS 连接分块回传
  CMD_FETCH_FILE = 'CMD_FETCH_FILE',
  RESP_FILE_CHUNK = 'RESP_FILE_CHUNK',
  RESP_FILE_ERROR = 'RESP_FILE_ERROR',

  // 消息通知
  MSG_TEXT = 'MSG_TEXT',
  MSG_SYSTEM = 'MSG_SYSTEM',
  MSG_NOTIFICATION = 'MSG_NOTIFICATION',
  // 消息 outbox：服务端持久化确认 / 接收端送达确认
  /** Relay → 发送端：消息已落库，附带该会话内的单调序号 */
  MSG_ACCEPTED = 'MSG_ACCEPTED',
  /** 接收端 → Relay：对端已本地持久化 */
  MSG_DELIVERED = 'MSG_DELIVERED',
  /** Relay → 发送端：转发接收端的送达确认 */
  MSG_DELIVERY_RECEIPT = 'MSG_DELIVERY_RECEIPT',

  // 文件传输生命周期（V2 Transfer Engine）
  CMD_CANCEL_TRANSFER = 'CMD_CANCEL_TRANSFER',
  RESP_TRANSFER_STATE = 'RESP_TRANSFER_STATE',

  // 文件上传（Web → Desktop）
  CMD_UPLOAD_FILE_CHUNK = 'CMD_UPLOAD_FILE_CHUNK',
  RESP_UPLOAD_ACK = 'RESP_UPLOAD_ACK',
  RESP_UPLOAD_ERROR = 'RESP_UPLOAD_ERROR',
  // V2 Upload Binary Streaming (P1-01)
  UPLOAD_START = 'UPLOAD_START',
  UPLOAD_END = 'UPLOAD_END',
  UPLOAD_CANCEL = 'UPLOAD_CANCEL',
  // 上传目标目录与同名冲突协商
  CMD_LIST_UPLOAD_TARGETS = 'CMD_LIST_UPLOAD_TARGETS',
  RESP_UPLOAD_TARGETS = 'RESP_UPLOAD_TARGETS',
  CMD_UPLOAD_PRECHECK = 'CMD_UPLOAD_PRECHECK',
  RESP_UPLOAD_PRECHECK = 'RESP_UPLOAD_PRECHECK',
  RESP_UPLOAD_PROGRESS = 'RESP_UPLOAD_PROGRESS',
  // 断点续传（WebSocket 临时断线后从 Host 已写入字节处继续）
  CMD_UPLOAD_RESUME = 'CMD_UPLOAD_RESUME',
  RESP_UPLOAD_RESUME = 'RESP_UPLOAD_RESUME',
   // 目录变更推送（Host → Relay → All Clients）
   HOST_DIRS_UPDATED = 'HOST_DIRS_UPDATED',
  // 下一代 RTC 信令（只承载 offer/answer/candidate，不承载文件数据）
  RTC_SIGNAL = 'RTC_SIGNAL',
  /** 端侧连接路径/候选统计上报（Relay 消费，不转发、不持久化） */
  RTC_STATS = 'RTC_STATS',
  // P2P 文件传输控制面（文件块走 DataChannel，不经 Relay）
  CMD_P2P_TRANSFER_START = 'CMD_P2P_TRANSFER_START',
  CMD_P2P_TRANSFER_CANCEL = 'CMD_P2P_TRANSFER_CANCEL',
  /** 上传 DataChannel 失败时请求 Host 暂停并回传已确认写入的 offset */
  CMD_P2P_UPLOAD_STOP = 'CMD_P2P_UPLOAD_STOP',
  RESP_P2P_TRANSFER_ACCEPTED = 'RESP_P2P_TRANSFER_ACCEPTED',
  RESP_P2P_TRANSFER_PROGRESS = 'RESP_P2P_TRANSFER_PROGRESS',
  /** 接收端按实际写入/落盘确认的进度（分级 ACK），供发送端窗口与续传使用 */
  RESP_P2P_TRANSFER_ACK = 'RESP_P2P_TRANSFER_ACK',
  RESP_P2P_TRANSFER_COMPLETE = 'RESP_P2P_TRANSFER_COMPLETE',
  RESP_P2P_TRANSFER_ERROR = 'RESP_P2P_TRANSFER_ERROR',
  RESP_P2P_UPLOAD_STOPPED = 'RESP_P2P_UPLOAD_STOPPED',
  // 错误处理
  ERROR = 'ERROR',
  ACK = 'ACK',
}

// ===== 基础消息结构 =====
export interface WSMessage {
  id: string;
  type: WSMessageType | string;
  payload: unknown;
  timestamp: number;
  sessionId?: string;
  senderId?: string;
  senderType?: string;
}

// ===== 文件条目 =====
export interface FileEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  size: number;
  modifiedAt: number;
  extension: string;
  isPreviewable: boolean;
  /** Host 计算的有效下载权限：根列表条目为共享根自身权限，普通目录条目按真实路径与任一可下载根匹配（与下载授权同源）；旧版 Host 可能为 undefined */
  permission?: 'readonly' | 'download';
}

// ===== 中继路由字段 =====
// Relay 在转发 CMD_* 时注入到 payload；Host 必须在 RESP_* 中原样回显,
// Relay 依赖这两个字段把响应路由回正确的 Client。
export interface RelayRoutingFields {
  clientId?: string;
  sessionId?: string;
}

// ===== 目录操作 Payload =====
export interface CmdListDirPayload extends RelayRoutingFields {
  path: string;
  requestId: string;
}

export interface RespDirListPayload extends RelayRoutingFields {
  requestId: string;
  /** 列出的目录路径；为 null 时表示白名单根列表（CMD_LIST_ALLOWED 的响应） */
  path: string | null;
  entries: FileEntry[];
  parentPath: string | null;
}

export interface RespDirErrorPayload extends RelayRoutingFields {
  requestId: string;
  code: string;
  message: string;
}

// ===== 文件预览 Payload =====
export interface CmdRequestPreviewPayload extends RelayRoutingFields {
  filePath: string;
  requestId: string;
}

export interface RespPreviewReadyPayload extends RelayRoutingFields {
  requestId: string;
  /**
   * Host 本机文件服务器地址（含单次令牌）。仅 Relay 侧代理使用；
   * Relay 转发给 Client 前会剥离该字段，浏览器应使用 resourceId 走代理。
   */
  previewUrl?: string;
  fileName: string;
  fileSize: number;
  extension: string;
  /**
   * Host 按扩展名给出的文件类别（与文件列表的 `getFileCategory` 同源）。
   * 取值包含 `video`/`spreadsheet`/`document`：这些类别虽然不在弹窗里内联渲染，
   * 但 `/preview` 页会用它们选择播放器或查看器，协议层不能只承认其中一部分。
   */
  category: FileCategory;
  expiresAt: number;
  /** P1-04: Opaque resource ID for URL-safe preview access (filePath not in URL) */
  resourceId?: string;
}

export interface RespPreviewErrorPayload extends RelayRoutingFields {
  requestId: string;
  code: string;
  message: string;
}

// ===== 文件下载 Payload =====
export interface CmdRequestDownloadPayload extends RelayRoutingFields {
  filePath: string;
  requestId: string;
}

export interface RespDownloadReadyPayload extends RelayRoutingFields {
  requestId: string;
  /**
   * Host 本机文件服务器地址（含单次令牌）。仅 Relay 侧代理使用；
   * Relay 转发给 Client 前会剥离该字段，浏览器应使用 resourceId 走代理。
   */
  downloadUrl?: string;
  fileName: string;
  fileSize: number;
  expiresAt: number;
  /** P1-04: Opaque resource ID for URL-safe file access (filePath not in URL) */
  resourceId?: string;
  /** P2P 下载的一次性授权句柄（Host 启用 RTC 时下发） */
  p2pHandle?: string;
  /** File identity validator for conditional Range resume (strong ETag). */
  etag?: string;
  /** HTTP-date identity validator, used when If-Range carries a date. */
  lastModified?: string;
}

export interface RespDownloadErrorPayload extends RelayRoutingFields {
  requestId: string;
  code: string;
  message: string;
}

// ===== 文件隧道 Payload（Relay ↔ Host 专用，永不中继给 Client） =====
export interface CmdFetchFilePayload {
  transferId: string;
  /** 下载/预览令牌（单次使用，由 CMD_REQUEST_DOWNLOAD / CMD_REQUEST_PREVIEW 签发） */
  token: string;
  /** 字节范围（含端点）；缺省表示完整文件。仅支持 start-end 形式 */
  rangeStart?: number;
  rangeEnd?: number;
  /** 请求方客户端 ID，由 Relay 注入，用于 validateDownloadToken 的令牌绑定校验 */
  clientId?: string;
}

/**
 * RESP_FILE_CHUNK 的线上格式（P1-12）：非空分块的首选传输方式是
 * `packages/shared/src/file-tunnel-codec.ts` 定义的自描述二进制 WS 帧
 * （`encodeFileChunkFrame`/`decodeFileChunkFrame`），而不是本接口描述的
 * JSON+base64 形式。Relay 通过 WS `message` 事件的 `isBinary` 标志区分两种格式，
 * 二进制路径优先；本接口仅用于：
 *  - 空文件场景（totalSize === 0 的单帧 eof 响应，仍走 JSON）；
 *  - 旧版（未更新）Host 走的 legacy JSON 解析路径的解析目标类型。
 * 两条路径最终都规范化为内部 `data: Buffer` 形态，proxy.ts 无需分支处理。
 */
export interface RespFileChunkPayload {
  transferId: string;
  /** 分块序号，从 0 递增 */
  seq: number;
  /** base64 编码的文件内容分块；eof 帧可为空串 */
  data: string;
  eof: boolean;
  /**
   * 以下文件元信息字段只在首帧（seq === 0）携带，后续分块帧省略——
   * 消费端构造响应头只需读取首帧。
   */
  /** 文件总大小（字节），Relay 据此构造 Content-Range */
  totalSize?: number;
  /** 本次传输实际覆盖的字节范围（含端点） */
  rangeStart?: number;
  rangeEnd?: number;
  /** MIME 类型（预览需要；下载用 octet-stream） */
  contentType?: string;
  fileName?: string;
}

export interface RespFileErrorPayload {
  transferId: string;
  code: string;
  message: string;
}


// ===== 传输生命周期协议（V2 Transfer Engine） =====

/** 传输状态枚举 —— 所有 transfer 状态切换必须使用这些值 */
export enum TransferState {
  PENDING = 'pending',
  ACCEPTED = 'accepted',
  STREAMING = 'streaming',
  PAUSED = 'paused',
  CANCELLED = 'cancelled',
  FAILED = 'failed',
  COMPLETED = 'completed',
}

/** 取消传输命令 payload */
export interface CmdCancelTransferPayload {
  transferId: string;
  reason?:
    | 'user_cancel'
    | 'client_disconnect'
    | 'session_revoked'
    | 'proxy_closed'
    | 'timeout';
}

/** 传输状态通知 payload */
export interface RespTransferStatePayload {
  transferId: string;
  state: TransferState;
  /** 已传输字节数（可选，用于进度追踪） */
  transferredBytes?: number;
  /** 期望总字节数（可选） */
  expectedBytes?: number;
  /** 失败或取消时的错误码 */
  errorCode?: string;
  /** 失败或取消时的可读消息 */
  errorMessage?: string;
  /** 取消原因（仅 CANCELLED 状态） */
  cancelReason?: CmdCancelTransferPayload['reason'];
}
// ===== 消息 Payload =====
export interface MsgTextPayload {
  content: string;
  senderId?: string;
  senderLabel?: string;
  /**
   * 幂等键：发送端为每条消息生成一次，重发（重连重试、REST 回退）保持不变。
   * Relay 以它做 `INSERT OR IGNORE`，避免同一消息落库两次。
   */
  idempotencyKey?: string;
  /** 发送端本地时间戳（毫秒）；接收端展示发送时刻，Relay 不信任它做排序 */
  clientTimestamp?: number;
}

/**
 * 消息投递状态（阶段 6 outbox）。
 *
 * `queued`    发送端已落本地 outbox，尚未确认服务端接受；
 * `accepted`  服务端已持久化（可安全断线，重连后按 cursor 拉取）；
 * `delivered` 对端已本地持久化并回 ACK；
 * `read`      对端已读（仅客户端侧语义，服务端记录 readAt）；
 * `failed`    超过重试上限或服务端明确拒绝。
 */
export type MessageDeliveryState = 'queued' | 'accepted' | 'delivered' | 'read' | 'failed';

/** Relay → 发送端：消息已被服务端持久化（outbox ACK） */
export interface MsgAcceptedPayload extends RelayRoutingFields {
  /** 被接受的原始消息 id（= 发送端生成的 messageId） */
  messageId: string;
  /** 服务端单调序号，接收端按此 cursor 增量同步 */
  seq: number;
  /** 服务端落库时间（秒） */
  acceptedAt: number;
}

/** 接收端 → Relay：对端已本地持久化 */
export interface MsgDeliveredPayload extends RelayRoutingFields {
  messageId: string;
  /** 接收端本地持久化时间（毫秒） */
  deliveredAt: number;
}

/** Relay → 发送端：对端已确认送达（转发接收端的 MSG_DELIVERED） */
export interface MsgDeliveryReceiptPayload extends RelayRoutingFields {
  messageId: string;
  deliveredAt: number;
}

export interface MsgSystemPayload {
  content: string;
  level: 'info' | 'warning' | 'error';
}

// ===== 连接事件 Payload =====
export interface ClientJoinedPayload {
  clientId: string;
  clientLabel: string;
  timestamp: number;
  /** Host 重连时 Relay 补发的在线客户端快照（非新加入事件，Host 不弹通知） */
  resync?: boolean;
}

export interface ClientLeftPayload {
  clientId: string;
  timestamp: number;
}

export interface HostOnlinePayload {
  hostId: string;
  hostName: string;
  timestamp: number;
}

export interface HostOfflinePayload {
  hostId: string;
  timestamp: number;
}

export interface SessionRevokedPayload {
  sessionId: string;
  reason: string;
  timestamp: number;
}

// ===== 错误 Payload =====
export interface ErrorPayload {
  code: string;
  message: string;
  details?: unknown;
}

// ===== 文件类别 =====
export type UploadCategory = 'images' | 'videos' | 'documents' | 'archives' | 'markdown';

/** 单文件上传上限（字节）。Host 是最终执行方，Web 在读取/哈希前先用同一常量拦截。 */
export const MAX_UPLOAD_FILE_BYTES = 100 * 1024 * 1024;

/**
 * Relay 允许在「发往 Host 的出站缓冲」里积压的上传字节上限。
 *
 * 这个值不是孤立的：客户端按 `DEFAULT_ACK_WINDOW_BYTES` 限制未确认在途字节，
 * 两者必须留出余量。相等时客户端的流控永远来不及生效——窗口填满的那一刻，
 * Relay 的缓冲也正好顶到上限，随后每一帧都判越界并直接断开连接。
 * 浏览器侧的窗口因此取本值的一半，见 `apps/web/src/lib/upload-ack.ts`。
 */
export const RELAY_UPLOAD_BUFFER_LIMIT = 8 * 1024 * 1024;

/**
 * 暂停上传的可恢复窗口（毫秒）。
 *
 * Host 在断连后保留临时文件与 sidecar，浏览器在刷新后保留恢复记录与源文件
 * 句柄——这三处的有效期必须一致：任何一方比另一方短，都会让「恢复」按钮
 * 引导用户去做一次注定失败的续传。Host 是唯一能真正决定「还能不能续传」的
 * 一方，因此以它的保留期为准，Web 端不再各自定义。
 */
export const UPLOAD_RESUME_TTL_MS = 10 * 60 * 1000;

// ===== 文件上传 Payload（Web → Desktop） =====
export interface CmdUploadFileChunkPayload extends RelayRoutingFields {
  uploadId: string;
  fileName: string;
  mimeType: string;
  category: UploadCategory;
  chunkIndex: number;
  totalChunks: number;
  totalSize: number;
  /** base64 编码的文件分块内容 */
  data: string;
}

export interface RespUploadAckPayload extends RelayRoutingFields {
  uploadId: string;
  fileName: string;
  savedPath: string;
  fileSize: number;
}

export interface RespUploadErrorPayload extends RelayRoutingFields {
  uploadId: string;
  /** 机器可读的错误码（UPLOAD_SKIPPED / DISK_FULL / SIZE_MISMATCH …） */
  code?: string;
  message: string;
}

// ===== V2 Upload Binary Streaming Payload（P1-01） =====

/** 同名文件处理策略：自动重命名 / 覆盖 / 跳过 */
export type UploadConflictPolicy = 'rename' | 'overwrite' | 'skip';

/** Host 配置的一个上传目标目录 */
export interface UploadTargetInfo {
  category: UploadCategory;
  /** Host 上的绝对保存目录 */
  path: string;
}

export interface CmdListUploadTargetsPayload extends RelayRoutingFields {
  requestId: string;
}

export interface RespUploadTargetsPayload extends RelayRoutingFields {
  requestId: string;
  targets: UploadTargetInfo[];
  /** 查询失败时的用户可读原因（targets 为空） */
  error?: string;
}

/**
 * 上传前预检：在不发送文件内容的前提下确认目标目录是否已有同名文件，
 * 供 Web 端在冲突时让用户选择跳过/覆盖/重命名。
 */
export interface CmdUploadPrecheckPayload extends RelayRoutingFields {
  requestId: string;
  fileName: string;
  category: UploadCategory;
  /** 覆盖 category 推导出的目标目录；缺省按 category */
  targetCategory?: UploadCategory;
}

export interface RespUploadPrecheckPayload extends RelayRoutingFields {
  requestId: string;
  fileName: string;
  exists: boolean;
  /** 自动重命名策略下的建议文件名（仅 exists 时返回） */
  suggestedName?: string;
  /** 预检失败原因（如 Host 无法访问目标目录） */
  error?: string;
}

/** Host 已确认写入的字节数，用于驱动真实上传进度 */
export interface RespUploadProgressPayload extends RelayRoutingFields {
  uploadId: string;
  receivedBytes: number;
  totalSize: number;
}

/** 上传完整性声明：客户端在发送内容前声明整份文件的摘要 */
export interface UploadIntegrity {
  algorithm: 'sha256';
  /** 小写十六进制 SHA-256（64 个字符） */
  digest: string;
}

export interface UploadStartPayload extends RelayRoutingFields {
  uploadId: string;
  fileName: string;
  mimeType: string;
  category: UploadCategory;
  totalSize: number;
  /** 保存到 Host 的哪个配置目录；缺省按 category */
  targetCategory?: UploadCategory;
  /** 同名文件处理策略；缺省 rename（保持旧行为） */
  conflictPolicy?: UploadConflictPolicy;
  /** 可选：Host 提交前校验整份文件摘要，不匹配则丢弃临时文件 */
  integrity?: UploadIntegrity;
  /** 断线后保留临时文件并允许续传；缺省 false（旧客户端断连即取消） */
  resumable?: boolean;
}

/** 客户端请求从 Host 已写入的字节处继续上传 */
export interface CmdUploadResumePayload extends RelayRoutingFields {
  uploadId: string;
}

/**
 * Host 返回可续传位置。`status` 表示任务已在旧连接上提交完成——ACK 可能
 * 丢在已断开的连接上，客户端据此收尾而不是重新上传。
 */
export interface RespUploadResumePayload extends RelayRoutingFields {
  uploadId: string;
  receivedBytes: number;
  nextSeq: number;
  totalSize: number;
  status?: 'completed' | 'skipped';
  savedPath?: string;
  error?: string;
}

export interface UploadEndPayload extends RelayRoutingFields {
  uploadId: string;
}

export interface UploadCancelPayload extends RelayRoutingFields {
  uploadId: string;
  reason?: 'user_cancel' | 'client_disconnect' | 'timeout';
}

// ===== 下一代 RTC 信令 =====
// 仅用于 Host 与 Browser 之间的 session-scoped 信令交换；文件数据仍走现有
// WSS Relay（后续由 DataChannel 承载）。Relay 不会把信令写入数据库或普通访问日志。
export type RtcSignalKind =
  | 'offer'
  | 'answer'
  | 'ice-candidate'
  | 'ice-complete'
  /** 重启请求：携带当前 peerGeneration，对端以 restart-accepted/failed 回应 */
  | 'restart'
  /** 接受重启：nextGeneration 为本端建议的新代数 */
  | 'restart-accepted'
  /** 重启完成：新一代已连接，携带选中的数据路径 */
  | 'restart-complete'
  /** 重启失败：附带可重试间隔与是否允许回退 WSS */
  | 'restart-failed'
  | 'close';

export interface RtcSessionDescriptionPayload {
  type: 'offer' | 'answer';
  sdp: string;
}

export interface RtcIceCandidatePayload {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string;
}

/**
 * Host 对自身 DTLS 指纹的签名证明（M8）。
 * Browser 用 publicKey 校验 signature，确认 answer SDP 中的 a=fingerprint
 * 确实由 Host 签发；首次连接按 TOFU 固定 publicKey，后续变化即拒绝。
 */
export interface RtcHostIdentityProof {
  version: 1;
  algorithm: 'ecdsa-p256-sha256';
  /** base64url(SPKI DER) 公钥 */
  publicKey: string;
  /** 规范化指纹：`sha-256 XX:XX:...`（与 answer SDP 的 a=fingerprint 一致） */
  fingerprint: string;
  /** base64url(IEEE P1363 ECDSA-SHA256 签名) */
  signature: string;
}

export interface RtcSignalPayload extends RelayRoutingFields {
  version: 1;
  kind: RtcSignalKind;
  /** 必须与发送连接或目标客户端的 session 绑定一致 */
  sessionId: string;
  /** Host → Client 时必填；Client → Host 由 Relay 根据连接元数据注入 */
  clientId?: string;
  /** 发送端生成的幂等 ID，Relay 在短窗口内去重 */
  signalId: string;
  /**
   * 本次 Peer 实例的代数，两端各自递增并在每次新 offer/answer 时对齐。
   * 接收端丢弃 generation 小于当前值的迟到信令，避免旧 Peer 的 candidate
   * 或 answer 混进新协商。旧客户端不携带时按 0 处理（等价于从不重启）。
   */
  peerGeneration?: number;
  /** 同一 generation 内单调递增的信令序号，用于丢弃乱序/重复信令；缺省按 0 处理 */
  signalSeq?: number;
  description?: RtcSessionDescriptionPayload;
  candidate?: RtcIceCandidatePayload;
  /** 仅 offer：Browser 生成的随机挑战，Host 在 hostIdentity 中签名 */
  challenge?: string;
  /** 仅 answer：Host 对 answer SDP 指纹的签名证明 */
  hostIdentity?: RtcHostIdentityProof;
  /**
   * 仅 restart-* 消息：
   * - restart-accepted 的 nextGeneration 为接受方建议的新代数
   * - restart-complete 的 selectedPath 为新一代选中的数据路径
   * - restart-failed 的 retryAfterMs/fallbackAllowed 决定重试还是回退 WSS
   */
  restart?: RtcRestartInfo;
  sentAt: number;
}

export interface RtcRestartInfo {
  /** 重启原因（已脱敏的短文本，不含路径/IP/SDP） */
  reason?: string;
  /** 幂等 nonce：同一次重启请求的重复投递据此识别 */
  nonce?: string;
  nextGeneration?: number;
  selectedPath?: 'direct' | 'turn';
  code?: string;
  retryAfterMs?: number;
  fallbackAllowed?: boolean;
}

// ===== RTC 连接路径与候选统计 =====
// 只用于运营聚合（路径分布、TURN 使用率、失败率），不包含文件名、路径或 IP。
export type RtcReportPath = 'direct' | 'turn' | 'relay' | 'failed';
export type RtcCandidateType = 'host' | 'srflx' | 'prflx' | 'relay' | 'unknown';
export type RtcTransportType = 'udp' | 'tcp' | 'tls' | 'unknown';

export interface RtcStatsPayload extends RelayRoutingFields {
  version: 1;
  path: RtcReportPath;
  /** 汇总方角色；Relay 会用连接元数据覆盖，不信任 payload 自报 */
  role?: 'host' | 'client';
  selectedLocalType?: RtcCandidateType;
  selectedRemoteType?: RtcCandidateType;
  transportType?: RtcTransportType;
  rttMs?: number;
  bytesSent?: number;
  bytesReceived?: number;
  durationMs?: number;
  /** P2P 不可用/中断原因（已脱敏的短文本，不含路径/IP） */
  fallbackReason?: string;
  /** 遥测关联（阶段 1）：connectionId / transferId / attemptId / peerGeneration 可回溯一次失败任务 */
  connectionId?: string;
  transferId?: string;
  attemptId?: string;
  peerGeneration?: number;
  /** 阶段 1 采样指标（与 TelemetryMetrics 对齐，全部可选） */
  handshakeMs?: number;
  iceMs?: number;
  ttfbMs?: number;
  throughputBps?: number;
  bufferedBytes?: number;
  receiverWriteLatencyMs?: number;
  checkpointBytes?: number;
  resumeCount?: number;
}

// ===== P2P 文件传输控制面 =====
// 只承载授权/进度/取消；文件 chunk 走 DataChannel（P2P frame codec）。
export type P2pTransferMode = 'download' | 'upload';
export type P2pCancelReason = 'user_cancel' | 'client_disconnect' | 'timeout';

export interface CmdP2pTransferStartPayload extends RelayRoutingFields {
  transferId: string;
  mode: P2pTransferMode;
  /** 下载：复用 Host 签发的短时、clientId-bound 下载令牌 */
  token?: string;
  /**
   * 下载：RESP_DOWNLOAD_READY 下发的一次性授权句柄。
   * 句柄由 Host 映射到下载令牌，避免令牌出现在控制面 payload 中。
   */
  p2pHandle?: string;
  /** 下载：可选 Range（含端点） */
  rangeStart?: number;
  rangeEnd?: number;
  /** 上传：复用 UPLOAD_START 的权限/冲突/完整性元数据；transferId 必须等于 uploadId */
  upload?: UploadStartPayload;
}

export interface CmdP2pTransferCancelPayload extends RelayRoutingFields {
  transferId: string;
  reason?: P2pCancelReason;
}

/** 上传 DataChannel 不可继续时，把字节流停在 Host 已确认写入的位置，保留续传点。 */
export interface CmdP2pUploadStopPayload extends RelayRoutingFields {
  transferId: string;
}

export interface RespP2pTransferAcceptedPayload extends RelayRoutingFields {
  transferId: string;
  mode: P2pTransferMode;
  /** 下载：Host 实际打开的文件大小与区间（供客户端校验首帧） */
  totalSize?: number;
  rangeStart?: number;
  rangeEnd?: number;
  /** 下载：Host 打开文件时计算的强 ETag；与 RESP_DOWNLOAD_READY 不一致时不得拼接 */
  etag?: string;
}

export interface RespP2pTransferProgressPayload extends RelayRoutingFields {
  transferId: string;
  mode: P2pTransferMode;
  transferredBytes: number;
  totalBytes?: number;
}

export interface RespP2pTransferCompletePayload extends RelayRoutingFields {
  transferId: string;
  mode: P2pTransferMode;
  totalBytes?: number;
  /** 上传可选：Host 计算的实际 SHA-256 */
  sha256?: string;
}

export interface RespP2pTransferErrorPayload extends RelayRoutingFields {
  transferId: string;
  code: string;
  message: string;
}

/**
 * 应用层 ACK 类型（与 transfer/identity.ts 的 TransferAckKind 同值）。
 * 这里内联字面量而不是 import，避免 ws-types ↔ transfer/model 的循环依赖。
 */
export type TransferAckKindWire = 'received' | 'written' | 'checkpointed' | 'committed';

/**
 * 接收端 ACK：告诉发送端“我已经按序收下/写入/落盘到哪个位置”。
 * 只有 ackKind === 'checkpointed' 的 durableOffset 可作为跨进程续传点。
 */
export interface RespP2pTransferAckPayload extends RelayRoutingFields {
  transferId: string;
  attemptId: string;
  peerGeneration: number;
  ackKind: TransferAckKindWire;
  nextExpectedSeq: number;
  receivedOffset: number;
  durableOffset: number;
  updatedAt: number;
}

export type P2pUploadStopStatus = 'paused' | 'completed' | 'unknown';

export interface RespP2pUploadStoppedPayload extends RelayRoutingFields {
  transferId: string;
  status: P2pUploadStopStatus;
  /** Host 磁盘已确认写入（重开后仍需核对 stat）的字节数 */
  receivedBytes: number;
  nextSeq: number;
  totalSize: number;
  savedPath?: string;
  sha256?: string;
  message?: string;
}
