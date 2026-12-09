/**
 * 每个 transfer 只能绑定一种数据通道（Legacy WS 或 P2P DataChannel）。
 * bind 是原子的：同一 transferId 重复绑定（包括相同传输）返回 false，
 * 防止同一传输同时在两条通道写数据。
 */
export type BoundTransferTransport = 'ws' | 'p2p';

export class TransferTransportRegistry {
  private readonly bindings = new Map<string, BoundTransferTransport>();

  bind(transferId: string, transport: BoundTransferTransport): boolean {
    if (!transferId || this.bindings.has(transferId)) return false;
    this.bindings.set(transferId, transport);
    return true;
  }

  release(transferId: string): boolean {
    return this.bindings.delete(transferId);
  }

  get(transferId: string): BoundTransferTransport | undefined {
    return this.bindings.get(transferId);
  }

  has(transferId: string): boolean {
    return this.bindings.has(transferId);
  }

  clear(): void {
    this.bindings.clear();
  }
}

export const transferTransportRegistry = new TransferTransportRegistry();
