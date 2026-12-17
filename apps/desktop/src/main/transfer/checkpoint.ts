/**
 * 上传检查点策略（transport-neutral）
 *
 * 每个 chunk 都 fsync + 写 SQLite 会造成严重写放大；完全不检查点又会让
 * 断电恢复点永远停在 0。这里按「字节阈值 + 时间阈值」决定何时做一次
 * 检查点（fsync 后事务提交 durableOffset）。
 *
 * 默认 4 MiB / 1.5 秒；调用方可在压测后调整，但必须保持两者都有限。
 */

export interface CheckpointPolicyOptions {
  /** 累计写入多少字节后触发检查点 */
  bytesThreshold?: number;
  /** 距上次检查点多久后触发（毫秒） */
  intervalMs?: number;
  now?: () => number;
}

export const DEFAULT_CHECKPOINT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_CHECKPOINT_INTERVAL_MS = 1500;

export class CheckpointPolicy {
  readonly bytesThreshold: number;
  readonly intervalMs: number;

  private readonly now: () => number;
  private lastCheckpointOffset = 0;
  private lastCheckpointAt: number;

  constructor(options: CheckpointPolicyOptions = {}) {
    this.bytesThreshold = Math.max(1, options.bytesThreshold ?? DEFAULT_CHECKPOINT_BYTES);
    this.intervalMs = Math.max(1, options.intervalMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS);
    this.now = options.now ?? Date.now;
    this.lastCheckpointAt = this.now();
  }

  /**
   * 是否需要为当前进度做检查点。
   * eof 时必须检查点，否则最后一次写入没有持久化恢复点。
   */
  shouldCheckpoint(state: {
    receivedOffset: number;
    eof?: boolean;
    force?: boolean;
  }): boolean {
    if (state.force || state.eof) return true;
    if (state.receivedOffset <= this.lastCheckpointOffset) return false;
    if (state.receivedOffset - this.lastCheckpointOffset >= this.bytesThreshold) return true;
    return this.now() - this.lastCheckpointAt >= this.intervalMs;
  }

  /** 检查点成功后调用，推进基准 */
  markCheckpointed(offset: number, at: number = this.now()): void {
    if (offset < this.lastCheckpointOffset) {
      throw new Error('CheckpointPolicy: checkpoint offset must not move backwards');
    }
    this.lastCheckpointOffset = offset;
    this.lastCheckpointAt = at;
  }

  get state(): { lastCheckpointOffset: number; lastCheckpointAt: number } {
    return {
      lastCheckpointOffset: this.lastCheckpointOffset,
      lastCheckpointAt: this.lastCheckpointAt,
    };
  }

  /** 从 Journal 恢复时同步基准，避免重启后立即重复检查点 */
  restore(offset: number, at: number = this.now()): void {
    this.lastCheckpointOffset = offset;
    this.lastCheckpointAt = at;
  }
}
