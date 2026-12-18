/**
 * 多实例部署的启动守卫
 *
 * 控制面（信令、控制消息、session revoke）可以跨实例转发，但二进制文件帧
 * 只在本地 socket 之间流动。也就是说：文件传输要求同一会话的 Host 与 Client
 * 连接落在同一实例上（粘性路由）。
 *
 * 这个约束本身没问题，问题是**误配置时没有任何提示**：用户按多实例部署起来，
 * 控制面看起来完全正常，直到某次下载返回 `HOST_ON_OTHER_INSTANCE` 才发现。
 * 这里在启动时把结论打到日志和 `/health`，让部署错误在第一次请求前就可见。
 *
 * 判定不猜测「有没有配置粘性路由」——反代配置在进程之外，无法可靠探测。
 * 只做两件事：
 * 1. 集群总线启用（多实例）时明确记录「文件传输需要粘性路由」；
 * 2. 暴露 `cluster` 状态块，供监控与运维核对。
 */

export interface ClusterDeploymentStatus {
  /** 是否启用跨实例控制面（RB_REDIS_URL 已设置且成功连接） */
  enabled: boolean;
  /** 控制面模式：单实例进程内直连，或经 Redis 转发 */
  mode: 'single-instance' | 'redis';
  /**
   * 文件数据面路由要求。
   *
   * `local-socket` 表示二进制帧只走本实例 socket：多实例时必须让同一会话的
   * 两端落在同一实例。该值恒定，写进 health 是为了让运维不必翻代码。
   */
  dataPlane: 'local-socket';
  /** 多实例时运维必须自行保证的约束，单实例时为 null */
  requirement: string | null;
}

export interface ClusterDeploymentInput {
  /** RB_REDIS_URL 是否已设置 */
  redisConfigured: boolean;
  /** 总线是否真的连上（连接失败时为 false） */
  busEnabled: boolean;
}

const STICKY_REQUIREMENT =
  '多实例部署需要让同一会话的 Host 与 Client WebSocket 落在同一实例（粘性路由）；'
  + '否则文件传输会返回 HOST_ON_OTHER_INSTANCE';

export function describeClusterDeployment(
  input: ClusterDeploymentInput,
): ClusterDeploymentStatus {
  if (!input.redisConfigured) {
    return {
      enabled: false,
      mode: 'single-instance',
      dataPlane: 'local-socket',
      requirement: null,
    };
  }
  return {
    enabled: input.busEnabled,
    mode: 'redis',
    dataPlane: 'local-socket',
    // 配置了 Redis 但连不上：控制面实际退化为单实例，仍要提示部署意图
    requirement: STICKY_REQUIREMENT,
  };
}

/**
 * 启动时的部署自检。
 *
 * 返回需要记录/暴露的状态；不抛错——误配置应被看见，而不是让服务起不来。
 * （单实例是合法部署，只是不具备跨实例转发能力。）
 */
export function checkClusterDeployment(
  input: ClusterDeploymentInput,
): { status: ClusterDeploymentStatus; warnings: string[] } {
  const status = describeClusterDeployment(input);
  const warnings: string[] = [];

  if (input.redisConfigured && !input.busEnabled) {
    warnings.push(
      'RB_REDIS_URL 已设置但集群总线未连接成功：跨实例控制面不可用，'
      + '各实例将按单实例处理',
    );
  }
  // 只要部署意图是多实例（配置了 Redis），就提示粘性路由约束，
  // 不论总线当前是否健康
  if (status.requirement) {
    warnings.push(STICKY_REQUIREMENT);
  }
  return { status, warnings };
}
