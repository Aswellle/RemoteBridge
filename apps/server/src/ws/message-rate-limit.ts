/**
 * 每连接 WS JSON 消息令牌桶。
 *
 * 文件块走二进制帧，不在这里计数；JSON 控制消息（目录浏览、上传控制、聊天）
 * 共享一个桶。容量允许短时突发，长期速率由每分钟配额决定。
 */

export const WS_MESSAGE_RATE_PER_MIN = (() => {
  const parsed = Number(process.env.RB_WS_MSG_RATE_PER_MIN);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 1200;
})();

export const WS_MESSAGE_BURST = (() => {
  const parsed = Number(process.env.RB_WS_MSG_BURST);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 200;
})();

export class MessageTokenBucket {
  private tokens: number;
  private lastRefill: number;
  private readonly capacity: number;
  private readonly refillPerMs: number;

  constructor(capacity: number = WS_MESSAGE_BURST, perMinute: number = WS_MESSAGE_RATE_PER_MIN, now: number = Date.now()) {
    this.capacity = capacity;
    this.tokens = capacity;
    this.lastRefill = now;
    this.refillPerMs = perMinute / 60_000;
  }

  /** 消费一个令牌；桶空时返回 false。 */
  take(now: number = Date.now()): boolean {
    const elapsed = Math.max(0, now - this.lastRefill);
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerMs);
    this.lastRefill = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  get available(): number {
    return this.tokens;
  }
}
