import { describe, expect, it } from 'vitest';
import {
  checkClusterDeployment,
  describeClusterDeployment,
} from '../src/cluster/deployment-guard';

describe('cluster deployment guard', () => {
  it('reports single-instance mode when Redis is not configured', () => {
    const status = describeClusterDeployment({ redisConfigured: false, busEnabled: false });
    expect(status.mode).toBe('single-instance');
    expect(status.enabled).toBe(false);
    expect(status.requirement).toBeNull();
  });

  it('flags the sticky-routing requirement when Redis is enabled', () => {
    const status = describeClusterDeployment({ redisConfigured: true, busEnabled: true });
    expect(status.mode).toBe('redis');
    expect(status.enabled).toBe(true);
    expect(status.requirement).toContain('粘性路由');
    // 数据面永远是本地 socket：多实例无法把二进制帧转发到别的实例
    expect(status.dataPlane).toBe('local-socket');
  });

  it('warns when Redis is configured but the bus is down', () => {
    const { status, warnings } = checkClusterDeployment({ redisConfigured: true, busEnabled: false });
    expect(status.enabled).toBe(false);
    // 部署意图仍是多实例，必须提示，否则用户以为控制面已跨实例
    expect(status.mode).toBe('redis');
    expect(warnings.some((w) => w.includes('未连接成功'))).toBe(true);
    expect(warnings.some((w) => w.includes('粘性路由'))).toBe(true);
  });

  it('produces no warnings for a healthy single instance', () => {
    const { warnings } = checkClusterDeployment({ redisConfigured: false, busEnabled: false });
    expect(warnings).toEqual([]);
  });

  it('warns about sticky routing even when the bus is healthy', () => {
    const { warnings } = checkClusterDeployment({ redisConfigured: true, busEnabled: true });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('HOST_ON_OTHER_INSTANCE');
  });
});
