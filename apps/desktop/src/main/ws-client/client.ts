import WebSocket from 'ws';
import { nanoid } from 'nanoid';
import { WSMessage, WSMessageType, validateMessage } from '@remotebridge/shared';
import log from '../logger';

// ===== Relay 客户端配置 =====
interface RelayClientConfig {
  relayUrl: string;
  hostId: string;
  hostToken: string;
  onMessage?: (message: WSMessage) => void;
  onConnect?: () => void;
  /** 底层连接关闭；willReconnect 表示本客户端是否已调度自动重连，authFailure 表示 4001 交由身份恢复 */
  onDisconnect?: (info: { code: number; willReconnect: boolean; authFailure: boolean }) => void;
  onError?: (error: Error) => void;
  /** 认证失败（close 4001，token 过期/被吊销）。设置后 4001 不再盲目重连，由回调走重新注册流程 */
  onAuthFailure?: () => void;
}

// ===== RTT 追踪配置 =====
const RTT_MAX_SAMPLES = 10;

// ===== Relay 客户端类 =====
export class RelayClient {
  private ws: WebSocket | null = null;
  private config: RelayClientConfig;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelay = 1000;
  private maxReconnectDelay = 30000;
  private reconnectAttempts = 0;
  private isConnecting = false;
  private messageHandlers = new Map<string, (payload: unknown) => void>();
  /**
   * 追加消息监听器（同一类型可有多个，互不覆盖）。
   * 用于 peer/setup 这类可插拔模块，避免覆盖 handlers.ts 注册的主处理器。
   */
  private extraMessageHandlers = new Map<string, Set<(payload: unknown) => void>>();
  private binaryHandlers = new Array<(data: Buffer) => void>();
  private closeListeners = new Set<(error?: Error) => void>();
  private rttSamples: number[] = [];
  private lastPongAt: number | null = null;
  private pendingPings = new Map<string, number>();
  private pingInterval: NodeJS.Timeout | null = null;
  private openListeners = new Set<() => void>();
  /**
   * 本次 WS 连接的标识，每次建连重新生成。
   * 遥测样本带这个值，才能把「某次连接」与它的 Peer 生命周期关联起来；
   * 重连后旧样本不会被误认为同一条连接。
   */
  private connectionId: string | null = null;

  constructor(config: RelayClientConfig) {
    this.config = config;
  }

  // ===== 连接到 Relay Server =====
  async connect(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN || this.isConnecting) {
      return;
    }

    // 新连接重新计量 RTT / 心跳，避免展示上一次连接的旧值
    this.rttSamples = [];
    this.lastPongAt = null;
    this.pendingPings.clear();
    this.isConnecting = true;

    try {
      // SEC: 不在 URL 中传递 token（会出现在服务器/代理日志里），
      // 改为通过 WebSocket 握手头的 Authorization 字段发送。
      // 桌面端始终以 Host 身份连接；追加 type=host 使 Relay 接受 WS 握手
      // （Relay 要求 type 参数，否则返回 4001 Missing or invalid parameters）
      const wsUrl = this.config.relayUrl.includes('?')
        ? `${this.config.relayUrl}&type=host`
        : `${this.config.relayUrl}?type=host`;
      const ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${this.config.hostToken}` },
        // Host 只接收小型控制消息；上传二进制帧由 Relay 转发，单帧远小于此上限
        maxPayload: 1024 * 1024,
      });
      this.ws = ws;
      ws.on('open', () => {
        // 已被新连接替换或主动断开后，旧 socket 的迟到事件一律忽略
        if (this.ws !== ws) return;
        log.info('已连接到 Relay Server');
        this.reconnectAttempts = 0;
        this.reconnectDelay = 1000;
        this.isConnecting = false;
        this.connectionId = nanoid();
        this.config.onConnect?.();
        for (const listener of [...this.openListeners]) {
          try {
            listener();
          } catch (err) {
            log.error('连接建立监听器异常:', err);
          }
        }

        // 开始定期发送 PING 以测量 RTT
        this.startPingLoop();
      });

      ws.on('message', (data, isBinary) => {
        if (this.ws !== ws) return;
        // V2: Route binary frames to binary handlers (upload chunks)
        if (isBinary) {
          for (const handler of this.binaryHandlers) {
            try {
              handler(data as Buffer);
            } catch (err) {
              log.error('二进制消息处理器异常:', err);
            }
          }
          return;
        }
        try {
          // 未知类型 / 非法 envelope / 未注册校验器的载荷一律拒绝，
          // 不进入 messageHandlers 分发（默认拒绝原则）
          const message = validateMessage(JSON.parse(data.toString()));
          this.handleMessage(message);
        } catch (err) {
          log.error('解析或校验消息失败:', err);
        }
      });
      ws.on('close', (code, reason) => {
        log.info(`连接关闭: ${code} - ${reason}`);
        if (this.ws !== ws) return;
        this.isConnecting = false;
        this.stopPingLoop();
        // 4001 = token 被拒（过期/主机记录丢失）。拿同一个旧 token 重连只会无限 4001 ——
        // 交给恢复回调重新校验/注册身份；其余非 1000 关闭都会调度自动重连
        const authFailure = code === 4001 && !!this.config.onAuthFailure;
        const willReconnect = !authFailure && code !== 1000;
        this.config.onDisconnect?.({ code, willReconnect, authFailure });

        // 通知 transport 等订阅者：底层连接已断开（重连会换新 socket）
        for (const listener of [...this.closeListeners]) {
          try {
            listener(new Error(`连接关闭: ${code}`));
          } catch (err) {
            log.error('连接关闭监听器异常:', err);
          }
        }

        if (authFailure) {
          this.config.onAuthFailure!();
          return;
        }

        // 非正常关闭时持续重连（Host 是常驻代理，放弃重连等于永久离线）
        if (willReconnect) {
          this.scheduleReconnect();
        }
      });

      ws.on('error', (error) => {
        log.error('WebSocket 错误:', error);
        if (this.ws !== ws) return;
        this.isConnecting = false;
        this.config.onError?.(error as Error);
      });
    } catch (error) {
      this.isConnecting = false;
      this.config.onError?.(error as Error);
    }
  }

  // ===== 消息处理 =====
  private handleMessage(message: WSMessage): void {
    // 处理心跳 — 收到 PING 时回复 PONG
    if (message.type === WSMessageType.PING) {
      this.send({ ...message, type: WSMessageType.PONG });
      return;
    }

    // 处理 PONG — 计算 RTT
    if (message.type === WSMessageType.PONG) {
      const pingId = message.id;
      const sentAt = this.pendingPings.get(pingId);
      if (sentAt) {
        const rtt = Date.now() - sentAt;
        this.pendingPings.delete(pingId);
        this.lastPongAt = Date.now();
        this.rttSamples.push(rtt);
        if (this.rttSamples.length > RTT_MAX_SAMPLES) {
          this.rttSamples.shift();
        }
      }
      return;
    }

    // 调用通用处理器
    this.config.onMessage?.(message);

    // 调用类型特定处理器
    const handler = this.messageHandlers.get(message.type);
    if (handler) {
      handler(message.payload);
    }

    // 追加监听器：彼此隔离，单个抛错不影响其他监听器与主处理器
    const extras = this.extraMessageHandlers.get(message.type);
    if (extras) {
      for (const extra of [...extras]) {
        try {
          extra(message.payload);
        } catch (err) {
          log.error(`追加消息处理器异常 (${message.type}):`, err);
        }
      }
    }
  }

  // ===== 调度重连 =====
  private scheduleReconnect(): void {
    this.reconnectAttempts++;
    this.reconnectDelay = Math.min(
      this.reconnectDelay * 2,
      this.maxReconnectDelay
    );

    // PM4: 加 0-1000ms 随机抖动，防止服务重启时大量客户端同步重连
    const delay = this.reconnectDelay + Math.random() * 1000;
    log.debug(`将在 ${Math.round(delay)}ms 后重连 (第 ${this.reconnectAttempts} 次)`);

    this.reconnectTimer = setTimeout(() => {
      this.connect();
    }, delay);
  }

  // ===== 发送消息 =====
  // 返回是否实际发出：连接未 OPEN 时消息会被静默丢弃，调用方可据此决定是否
  // 中止后续工作（例如文件隧道在发送失败时停止继续读盘）。
  send(message: Partial<WSMessage>): boolean {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({
        id: message.id || nanoid(),
        type: message.type,
        payload: message.payload || {},
        timestamp: message.timestamp || Date.now(),
        sessionId: message.sessionId,
      }));
      return true;
    }
    log.warn(`send: 连接未就绪 (readyState=${this.ws?.readyState}), 丢弃消息 type=${message.type}`);
    return false;
  }

  // ===== 发送原始二进制帧（文件隧道二进制分块，见 file-tunnel-codec.ts） =====
  // ws 对 Buffer 载荷自动以二进制帧发送，无需额外标记。
  sendRaw(buffer: Buffer): boolean {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(buffer);
      return true;
    }
    log.warn(`sendRaw: 连接未就绪 (readyState=${this.ws?.readyState}), 丢弃二进制帧`);
    return false;
  }


  // ===== 注册消息处理器 =====
  on<T = unknown>(type: string, handler: (payload: T) => void): void {
    this.messageHandlers.set(type, handler as (payload: unknown) => void);
  }

  // ===== 追加消息处理器（不覆盖已有同类型处理器，返回取消订阅函数） =====
  addMessageListener<T = unknown>(type: string, handler: (payload: T) => void): () => void {
    let set = this.extraMessageHandlers.get(type);
    if (!set) {
      set = new Set();
      this.extraMessageHandlers.set(type, set);
    }
    const wrapped = handler as (payload: unknown) => void;
    set.add(wrapped);
    return () => {
      const current = this.extraMessageHandlers.get(type);
      if (!current) return;
      current.delete(wrapped);
      if (current.size === 0) this.extraMessageHandlers.delete(type);
    };
  }

  // ===== 注册二进制消息处理器（V2 Upload Chunk） =====
  onBinary(handler: (data: Buffer) => void): void {
    this.binaryHandlers.push(handler);
  }

  // ===== 移除二进制消息处理器 =====
  offBinary(handler: (data: Buffer) => void): void {
    const idx = this.binaryHandlers.indexOf(handler);
    if (idx >= 0) this.binaryHandlers.splice(idx, 1);
  }

  // ===== 注册底层连接关闭监听（返回取消订阅函数） =====
  onConnectionClose(handler: (error?: Error) => void): () => void {
    this.closeListeners.add(handler);
    return () => {
      this.closeListeners.delete(handler);
    };
  }

  // ===== 注册底层连接建立监听（含重连；返回取消订阅函数） =====
  onConnectionOpen(handler: () => void): () => void {
    this.openListeners.add(handler);
    return () => {
      this.openListeners.delete(handler);
    };
  }

  // ===== 移除消息处理器 =====
  off(type: string): void {
    this.messageHandlers.delete(type);
  }

  // ===== 断开连接 =====
  disconnect(): void {
    this.stopPingLoop();
    this.pendingPings.clear();
    this.rttSamples = [];
    this.lastPongAt = null;
    this.reconnectAttempts = 0;
    this.isConnecting = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close(1000, 'User disconnected');
      this.ws = null;
    }
  }

  // ===== 检查连接状态 =====
  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** 当前 WS 连接的标识；未连接时为 null。重连会换成新值。 */
  getConnectionId(): string | null {
    return this.connectionId;
  }

  // ===== 发送缓冲区水位（文件隧道按此做背压，避免大文件把内存撑爆） =====
  getBufferedAmount(): number {
    return this.ws?.bufferedAmount ?? 0;
  }

  // ===== 定期发送 PING 测量 RTT =====
  private startPingLoop(): void {
    this.stopPingLoop();
    this.pingInterval = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        // 清理超过 30s 未应答的 ping，防止 Map 无限增长
        const cutoff = Date.now() - 30000;
        this.pendingPings.forEach((sentAt, pingId) => {
          if (sentAt < cutoff) {
            this.pendingPings.delete(pingId);
          }
        });

        const id = nanoid();
        this.pendingPings.set(id, Date.now());
        this.send({ id, type: WSMessageType.PING, payload: {} });
      }
    }, 5000);
  }

  // ===== 停止 PING 循环 =====
  private stopPingLoop(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  /** 最近一次收到 Relay PONG（心跳应答）的时间戳；从未收到为 null */
  getLastPongAt(): number | null {
    return this.lastPongAt;
  }

  /** 当前自动重连尝试次数（0 表示未处于重连退避中） */
  getReconnectAttempts(): number {
    return this.reconnectAttempts;
  }

  /** 当前是否正在建立 WS 连接（含启动阶段尚未 OPEN 的情况） */
  isConnectingNow(): boolean {
    return this.isConnecting;
  }

  // ===== 获取配置（供 logs 等模块在解密异常时回退读取内存中的 token） =====
  getConfig(): Readonly<RelayClientConfig> {
    return this.config;
  }

  // ===== 获取平均 RTT =====
  getAverageRtt(): number {
    if (this.rttSamples.length === 0) return 0;
    const sum = this.rttSamples.reduce((a, b) => a + b, 0);
    return Math.round(sum / this.rttSamples.length);
  }
}

// ===== 创建全局实例 =====
let relayClient: RelayClient | null = null;

export function getRelayClient(): RelayClient | null {
  return relayClient;
}

export function createRelayClient(config: RelayClientConfig): RelayClient {
  if (relayClient) {
    relayClient.disconnect();
  }
  relayClient = new RelayClient(config);
  return relayClient;
}
