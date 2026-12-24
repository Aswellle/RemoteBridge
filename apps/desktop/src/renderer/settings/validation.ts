/**
 * 设置页内联配置校验（Inline Configuration Validation）。
 *
 * 纯函数，不发起网络请求，规则与主进程 `settings:save` / `config/connection-profile.ts`
 * 的校验口径保持一致，让用户在输入时就知道哪里不合法，而不是点「保存」后才弹错误。
 */

export interface FieldValidation {
  valid: boolean;
  error?: string;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h.startsWith('127.');
}

export function validateWsUrl(value: string | undefined | null): FieldValidation {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return { valid: false, error: '请填写 WebSocket 地址（ws:// 或 wss://）' };
  try {
    const url = new URL(trimmed);
    if (!['ws:', 'wss:'].includes(url.protocol)) {
      return { valid: false, error: '协议需为 ws:// 或 wss://' };
    }
    if (!url.hostname) return { valid: false, error: '地址缺少主机名或 IP' };
    if (url.username || url.password) {
      return { valid: false, error: '地址中不要包含用户名或密码等凭据' };
    }
    return { valid: true };
  } catch {
    return { valid: false, error: '地址格式不正确，示例：wss://relay.example.com/ws' };
  }
}

export function validateHttpUrl(value: string | undefined | null): FieldValidation {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return { valid: false, error: '请填写 API 端点（http:// 或 https://）' };
  try {
    const url = new URL(trimmed);
    if (!['http:', 'https:'].includes(url.protocol)) {
      return { valid: false, error: 'API 端点协议需为 http:// 或 https://' };
    }
    if (!url.hostname) return { valid: false, error: '端点地址缺少主机名或 IP' };
    if (url.username || url.password) {
      return { valid: false, error: '端点地址中不要包含用户名或密码' };
    }
    return { valid: true };
  } catch {
    return { valid: false, error: '地址格式不正确，示例：https://relay.example.com/api/v1' };
  }
}

export function validateRelayUrlForMode(
  value: string,
  mode: 'local' | 'custom' | 'connect',
): FieldValidation {
  const base = validateWsUrl(value);
  if (!base.valid || mode !== 'local') return base;
  const hostname = new URL(value.trim()).hostname;
  if (!isLoopbackHost(hostname)) {
    return { valid: false, error: '本机模式只允许 127.0.0.1 或 localhost 地址' };
  }
  return { valid: true };
}

export function validateRelayApiForMode(
  value: string,
  mode: 'local' | 'custom' | 'connect',
): FieldValidation {
  const base = validateHttpUrl(value);
  if (!base.valid || mode !== 'local') return base;
  const hostname = new URL(value.trim()).hostname;
  if (!isLoopbackHost(hostname)) {
    return { valid: false, error: '本机模式只允许 127.0.0.1 或 localhost 地址' };
  }
  return { valid: true };
}

export function validateRelayPort(port: number): FieldValidation {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return { valid: false, error: '端口需为 1024–65535 之间的整数' };
  }
  return { valid: true };
}

export function validateAbsoluteDirectoryPath(value: string | undefined | null, allowEmptyForDefault = true): FieldValidation {
  const trimmed = (value ?? '').trim();
  if (!trimmed) {
    return allowEmptyForDefault
      ? { valid: true }
      : { valid: false, error: '目录路径不能为空' };
  }
  // 绝对路径：Windows 盘符根、UNC \\server\share、POSIX /root
  const isAbsolute =
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    /^\\\\[^\\/]+[\\/]/.test(trimmed) ||
    trimmed.startsWith('/');
  if (!isAbsolute) {
    return { valid: false, error: '请输入绝对路径（如 D:\\Files 或 /home/user/files）' };
  }
  const lower = trimmed.toLowerCase().replace(/\//g, '\\').replace(/\\+$/, '');
  if (
    /^[a-z]:\\windows(\\|$)/.test(lower) ||
    /^[a-z]:\\program files( \(x86\))?(\\|$)/.test(lower) ||
    lower === '/etc' || lower.startsWith('/etc\\') ||
    lower === '/usr' || lower.startsWith('/usr\\') ||
    lower === '/bin' || lower.startsWith('/bin\\') ||
    lower === '/system' || lower.startsWith('/system\\')
  ) {
    return { valid: false, error: '不能将系统目录作为文件接收路径' };
  }
  return { valid: true };
}
