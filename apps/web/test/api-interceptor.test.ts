import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import axios, { type AxiosAdapter } from 'axios';
import api from '../src/lib/api';

/**
 * 401 响应拦截器回归测试。
 *
 * /auth/connect 对错误 PIN 返回 401（凭证本身无效，不是会话过期）。
 * 旧实现把它当「token 过期」走刷新流程：连接页没有 rb_refresh cookie，
 * 刷新必失败 → 清空 localStorage 并硬跳 /?reason=expired，把
 * 「PIN 码无效」误报成「会话已过期」。
 */

type Call = { url?: string };

function makeAdapter(handler: (config: Call) => never | { status: number; data: unknown }) {
  return async (config: Call) => {
    const result = handler(config);
    const response: any = {
      data: result ? result.data : undefined,
      status: result ? result.status : 401,
      statusText: 'OK',
      headers: {},
      config,
    };
    if (result) return response;
    const err: any = new Error('Request failed with status code 401');
    err.response = response;
    err.config = config;
    throw err;
  };
}

describe('api 401 响应拦截器', () => {
  let refreshPost: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    localStorage.clear();
    refreshPost = vi.spyOn(axios, 'post').mockResolvedValue({} as never);
  });

  afterEach(() => {
    refreshPost.mockRestore();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('不拦截 /auth/connect 的 401（错误 PIN 不触发刷新与跳转）', async () => {
    let calls = 0;
    api.defaults.adapter = makeAdapter((config) => {
      calls += 1;
      if (config.url?.includes('/auth/connect')) {
        return null as never; // 通过抛错路径返回 401
      }
      return null as never;
    }) as unknown as AxiosAdapter;

    await expect(api.post('/auth/connect', { pin: 'WRONGPIN1' })).rejects.toMatchObject({
      response: { status: 401 },
    });

    expect(calls).toBe(1);
    // 不应尝试刷新 token
    expect(refreshPost).not.toHaveBeenCalled();
    // 不应清空本地会话或跳转
    expect(window.location.href).not.toContain('reason=expired');
  });

  it('不拦截 /auth/refresh 自身的 401（避免刷新循环）', async () => {
    let calls = 0;
    api.defaults.adapter = makeAdapter((config) => {
      calls += 1;
      return null as never;
    }) as unknown as AxiosAdapter;

    await expect(api.post('/auth/refresh')).rejects.toMatchObject({
      response: { status: 401 },
    });
    expect(calls).toBe(1);
    expect(refreshPost).not.toHaveBeenCalled();
  });

  it('普通接口 401 仍走刷新并重试原请求', async () => {
    let callsToProtected = 0;
    api.defaults.adapter = makeAdapter((config) => {
      if (config.url?.includes('/protected')) {
        callsToProtected += 1;
        if (callsToProtected === 1) {
          return null as never; // 第一次 401
        }
        return { status: 200, data: { success: true } as unknown };
      }
      return null as never;
    }) as unknown as AxiosAdapter;

    const res = await api.get('/protected');

    expect(res.status).toBe(200);
    expect(callsToProtected).toBe(2);
    expect(refreshPost).toHaveBeenCalledTimes(1);
    expect(refreshPost.mock.calls[0][0]).toContain('/auth/refresh');
    expect(window.location.href).not.toContain('reason=expired');
  });
});
