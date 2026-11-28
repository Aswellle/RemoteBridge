/**
 * Bounded concurrency gate for inbound binary frames.
 *
 * `active` caps the number of frames being processed concurrently.
 * `waiters` is itself capped: once the queue is full the caller must stop
 * reading (close the connection) instead of letting memory grow with the
 * sender's throughput.
 */
export class BinaryFrameLimiter {
  private active = 0;
  private waiters: Array<() => void> = [];

  constructor(
    private readonly maxActive: number = 8,
    private readonly maxWaiters: number = 32,
  ) {}

  get activeCount(): number {
    return this.active;
  }

  get waitingCount(): number {
    return this.waiters.length;
  }

  isOverloaded(): boolean {
    return this.active >= this.maxActive && this.waiters.length >= this.maxWaiters;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxActive) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}
