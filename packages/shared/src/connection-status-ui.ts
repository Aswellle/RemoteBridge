/**
 * 跨端连接状态展示词汇（Desktop Host 与 Web Client 共用，只做状态解释与文案映射）。
 *
 * 设计原则（State Transparency & Consistency）：
 * - Host 进程在运行 ≠ Host 已连上 Relay；
 * - Web 浏览器已连上 Relay ≠ 远端 Host 在线（主机进程可能离线或重启）；
 * - 自动重连进行中 ≠ 需要用户重新输入连接码。
 */

export type HostRelayConnectionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'idle'
  | 'auth_recovering'
  | 'error';

export type StatusTone = 'online' | 'connecting' | 'warning' | 'danger' | 'offline';

export interface HostRelayStatusView {
  label: string;
  title: string;
  detail: string;
  tone: StatusTone;
}

export function describeHostRelayState(
  state: HostRelayConnectionState,
  options: { relayReachable?: boolean; lastError?: string | null } = {},
): HostRelayStatusView {
  const relayUnreachable = options.relayReachable === false;
  switch (state) {
    case 'connected':
      return {
        label: '已连接',
        title: '主机已就绪，可远程访问',
        detail: '主机已注册到 Relay。生成一次性连接码后，远程设备即可通过浏览器访问此电脑。',
        tone: 'online',
      };
    case 'connecting':
      return {
        label: '连接中',
        title: '正在连接 Relay…',
        detail: '正在向 Relay 注册主机，请稍候。',
        tone: 'connecting',
      };
    case 'reconnecting':
      return {
        label: '重连中',
        title: '连接中断，正在自动重连…',
        detail: 'Host 进程仍在后台运行，正在按退避间隔自动重连中继服务器；已建立的配对身份保持不变。',
        tone: 'warning',
      };
    case 'auth_recovering':
      return {
        label: '重新验证身份',
        title: '连接凭证需要更新，正在恢复…',
        detail: '中继服务器拒绝了当前登录凭证，正在自动重新校验或注册主机身份（最多每 10 秒重试一次）。',
        tone: 'warning',
      };
    case 'error':
      return {
        label: '连接异常',
        title: relayUnreachable ? '中继服务器不可达' : '无法连接到 Relay',
        detail: relayUnreachable
          ? '无法访问中继服务器。请确认 Relay 服务已启动，或在设置中检查服务器地址。'
          : '主机与 Relay 之间的连接出现异常。可在下方重试连接，或到设置中检查地址与证书配置。',
        tone: 'danger',
      };
    case 'idle':
    case 'disconnected':
    default:
      return {
        label: '未连接',
        title: relayUnreachable ? '中继服务器当前不可达' : '尚未连接到中继服务器',
        detail: relayUnreachable
          ? '当前无法访问配置的 Relay 服务器。请先启动服务器，或在设置中检查服务器地址。'
          : '点击「连接到 Relay 服务器」完成注册；连接成功后即可生成一次性连接码。',
        tone: 'offline',
      };
  }
}

export type WebConnectionViewKey =
  | 'no_session'
  | 'connecting'
  | 'reconnecting'
  | 'error'
  | 'host_offline'
  | 'connected';

export interface WebConnectionView {
  key: WebConnectionViewKey;
  /** 侧栏等紧凑位置的状态标签 */
  statusLabel: string;
  tone: StatusTone;
  title: string;
  description: string;
  /** 是否提供「重试连接」按钮 */
  canRetry: boolean;
}

export function deriveWebConnectionView(input: {
  connectionStatus: 'connected' | 'connecting' | 'disconnected' | 'error';
  sessionId: string | null;
  hostOnline?: boolean | null;
}): WebConnectionView {
  const { connectionStatus, sessionId, hostOnline } = input;
  const hasSession = Boolean(sessionId);

  if (!hasSession) {
    return {
      key: 'no_session',
      statusLabel: '未连接',
      tone: 'offline',
      title: '未连接到远程主机',
      description: '请先在连接页输入桌面端生成的 8 位连接码，连接成功后可在这里浏览文件与传输数据。',
      canRetry: false,
    };
  }

  if (connectionStatus === 'connected') {
    if (hostOnline === false) {
      return {
        key: 'host_offline',
        statusLabel: '主机离线',
        tone: 'warning',
        title: '远程主机暂时离线',
        description:
          '浏览器与中继服务器保持连接，会话仍然有效；但桌面端 Host 当前不在线。Host 重新上线后操作会自动恢复，期间发送的文件传输将等待主机响应。',
        canRetry: false,
      };
    }
    return {
      key: 'connected',
      statusLabel: '已连接',
      tone: 'online',
      title: '已连接到远程主机',
      description: '浏览器已通过中继服务器连接到远程主机，可以正常浏览文件与收发消息。',
      canRetry: false,
    };
  }

  if (connectionStatus === 'connecting') {
    return {
      key: 'connecting',
      statusLabel: '连接中',
      tone: 'connecting',
      title: '正在连接中继服务器…',
      description: '正在换取连接票据并建立控制通道，会话信息已保留，无需重新输入连接码。',
      canRetry: false,
    };
  }

  if (connectionStatus === 'error') {
    return {
      key: 'error',
      statusLabel: '连接出错',
      tone: 'danger',
      title: '暂时无法连接到中继服务器',
      description:
        '与 Relay 的连接未建立。请检查本机网络连接，或确认中继服务仍可访问；会话凭证仍在本地保留，可直接重试。',
      canRetry: true,
    };
  }

  // connectionStatus === 'disconnected' 且持有会话：底层自动重连正在运行
  return {
    key: 'reconnecting',
    statusLabel: '重连中',
    tone: 'warning',
    title: '连接暂时中断，正在自动重连…',
    description:
      '浏览器与中继服务器的连接已断开，客户端正在自动重连；已打开的页面上下文与待发送内容会保留，重连后自动同步。',
    canRetry: true,
  };
}
