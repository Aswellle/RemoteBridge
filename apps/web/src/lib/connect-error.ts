/**
 * 把连接码换会话（POST /auth/connect）的失败映射为中文、可操作的说明。
 *
 * 绝不把 axios 原文（如 `Network Error`、`Request failed with status code 401`）
 * 直接展示给中文用户。优先按服务端业务错误码判断，其次按 HTTP 状态码兜底。
 */
export function describeConnectError(err: unknown): string {
  const e = err as {
    code?: string;
    message?: string;
    response?: {
      status?: number;
      data?: { error?: { code?: string; message?: string } };
    };
  } | null | undefined;

  const status = e?.response?.status;
  const code = e?.response?.data?.error?.code || '';
  const serverMsg = e?.response?.data?.error?.message || '';

  switch (code) {
    case 'INVALID_PIN':
    case 'PIN_ALREADY_USED':
      return code === 'PIN_ALREADY_USED'
        ? '此连接码已被使用。连接码一次性有效，请在桌面端重新生成后输入新连接码。'
        : '连接码无效、已过期或已被使用。请在桌面端点击「生成连接码」获取新连接码。';
    case 'INVALID_PIN_FORMAT':
      return '连接码格式不正确，请输入桌面端显示的 8 位字母与数字。';
    case 'SESSION_LIMIT_EXCEEDED':
      return serverMsg && !/^[\x00-\x7F]+$/.test(serverMsg)
        ? serverMsg
        : '该主机或设备的活跃会话数已达上限。请先断开其他不再使用的会话后重试。';
    case 'SESSION_REVOKED':
      return '该会话已被主机端撤销，请重新获取连接码后再连接。';
    default:
      break;
  }

  if (status === 400 || status === 401) {
    return '连接码无效、已过期或已被使用。请在桌面端点击「生成连接码」获取新连接码。';
  }
  if (status === 409) {
    return '此连接码刚刚已被另一台设备使用。连接码一次性有效，请在桌面端重新生成。';
  }
  if (status === 429) {
    return '尝试次数过多，请稍等片刻后再试。';
  }
  if (status && status >= 500) {
    return '中继服务器暂时无法处理请求，请稍后重试；若持续失败请联系管理员检查服务状态。';
  }
  if (!e?.response || e?.code === 'ERR_NETWORK' || e?.code === 'ECONNABORTED' || e?.message === 'Network Error') {
    return '无法连接到服务器，请检查网络连接（或服务器地址配置）后重试。';
  }
  return '连接失败，请确认连接码来自当前在线的主机后重试。';
}
