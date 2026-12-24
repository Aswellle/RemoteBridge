import { describe, expect, it } from 'vitest';
import {
  deriveWebConnectionView,
  describeHostRelayState,
} from '../src/connection-status-ui';

describe('connection-status-ui 跨端状态词汇', () => {
  it('桌面端区分「正在重连」「恢复身份」「未连接」与「未启动主机进程」语义', () => {
    expect(describeHostRelayState('connected').tone).toBe('online');
    expect(describeHostRelayState('connected').title).toContain('主机已就绪');

    const reconnecting = describeHostRelayState('reconnecting');
    expect(reconnecting.title).toContain('正在自动重连');
    expect(reconnecting.detail).toContain('Host 进程仍在后台运行');
    expect(reconnecting.tone).toBe('warning');

    expect(describeHostRelayState('auth_recovering').detail).toContain('重新校验或注册');
    expect(describeHostRelayState('error', { relayReachable: false }).detail).toContain('请确认 Relay 服务已启动');
    expect(describeHostRelayState('disconnected').label).toBe('未连接');
    expect(describeHostRelayState('idle').label).toBe('未连接');
  });

  it('Web 端区分无会话、连接中、自动重连、出错与「WS 连着但 Host 离线」', () => {
    expect(deriveWebConnectionView({ connectionStatus: 'disconnected', sessionId: null }).key).toBe('no_session');
    expect(deriveWebConnectionView({ connectionStatus: 'connecting', sessionId: 's1' }).key).toBe('connecting');

    const reconnecting = deriveWebConnectionView({ connectionStatus: 'disconnected', sessionId: 's1' });
    expect(reconnecting.key).toBe('reconnecting');
    expect(reconnecting.canRetry).toBe(true);
    expect(reconnecting.description).toContain('自动重连');

    expect(deriveWebConnectionView({ connectionStatus: 'error', sessionId: 's1' }).key).toBe('error');

    // 关键反例：WS 连接仍是 connected，但 Host 已离线，不能展示绿色「已连接」
    const hostOffline = deriveWebConnectionView({
      connectionStatus: 'connected',
      sessionId: 's1',
      hostOnline: false,
    });
    expect(hostOffline.key).toBe('host_offline');
    expect(hostOffline.tone).toBe('warning');
    expect(hostOffline.statusLabel).toBe('主机离线');

    expect(
      deriveWebConnectionView({ connectionStatus: 'connected', sessionId: 's1', hostOnline: true }).key,
    ).toBe('connected');
  });
});
