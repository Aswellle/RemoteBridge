import { describe, expect, it } from 'vitest';
import { describeConnectError } from '@/lib/connect-error';

describe('describeConnectError 连接码错误中文化', () => {
  it('无效/已用/格式错误码映射为明确原因与重新生成指引，不泄漏 axios 英文原文', () => {
    for (const code of ['INVALID_PIN', 'INVALID_PIN_FORMAT']) {
      const msg = describeConnectError({ response: { status: 401, data: { error: { code, message: 'INVALID' } } } });
      expect(msg).toContain('连接码');
      expect(msg).not.toMatch(/[A-Za-z]{3,} Error/);
    }
    expect(describeConnectError({ response: { status: 409, data: { error: { code: 'PIN_ALREADY_USED' } } } }))
      .toContain('已被使用');
    expect(describeConnectError(new Error('Network Error'))).toContain('无法连接到服务器');
    expect(describeConnectError(new Error('Network Error'))).not.toContain('Network Error');
  });

  it('限流、会话超限与服务端错误分别给出对应建议', () => {
    expect(describeConnectError({ response: { status: 429, data: { error: { code: 'RATE_LIMITED' } } } })).toContain('稍等');
    expect(describeConnectError({
      response: { status: 429, data: { error: { code: 'SESSION_LIMIT_EXCEEDED', message: '该设备的活跃会话数已达上限，请先断开旧会话' } } },
    })).toBe('该设备的活跃会话数已达上限，请先断开旧会话');
    expect(describeConnectError({ response: { status: 502 } })).toContain('中继服务器');
  });
});
