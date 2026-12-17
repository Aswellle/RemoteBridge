/**
 * Transfer Protocol 版本协商与 v1/v2 互通。
 *
 * 滚动升级期间同一对端可能一边 v1 一边 v2，因此必须能**识别**而不是猜测：
 * - v2 帧以 magic 'RB'(0x52 0x42) 开头；
 * - v1 P2P 帧首字节是 version=1，第 2 字节是 kind(1/2)；
 * - v1 WS 隧道帧首字节同样是 version=1，但第 2 字节是 flags 位图。
 *
 * 本模块只做“这是哪一种帧”的判定与协商结果，解码仍交给各自的 codec，
 * 从而保证旧 parser 不被删除、旧对端不被破坏。
 */

import { P2P_FRAME_VERSION, decodeP2pFrame, type P2pFrame } from './p2p-frame-codec';
import {
  TRANSFER_FRAME_V2_VERSION,
  decodeTransferFrameV2,
  isTransferFrameV2,
  type TransferFrameV2,
} from './frame-v2';
import type { TransferV2ErrorCode } from './identity';

/** 双方可协商的传输协议版本；数字越大能力越强 */
export const SUPPORTED_TRANSFER_VERSIONS = [1, 2] as const;
export type TransferVersion = (typeof SUPPORTED_TRANSFER_VERSIONS)[number];

export type DetectedFrameKind =
  | { family: 'v2'; version: 2 }
  | { family: 'p2p-v1'; version: 1 }
  | { family: 'unknown' };

/**
 * 判定二进制帧属于哪一代协议。
 * 只在帧头层面判断，不解析 payload，也不抛错。
 */
export function detectTransferFrameKind(input: Uint8Array): DetectedFrameKind {
  if (isTransferFrameV2(input)) {
    return { family: 'v2', version: TRANSFER_FRAME_V2_VERSION };
  }
  if (input.byteLength >= 2 && input[0] === P2P_FRAME_VERSION) {
    return { family: 'p2p-v1', version: 1 };
  }
  return { family: 'unknown' };
}

/**
 * 协商结果：取双方都支持的最高版本。
 * 任一方缺少版本信息时按 v1 处理（旧客户端不发版本）。
 */
export function negotiateTransferVersion(
  localSupported: readonly number[],
  remoteSupported?: readonly number[] | null,
): TransferVersion {
  const local = localSupported.filter(
    (v): v is TransferVersion => (SUPPORTED_TRANSFER_VERSIONS as readonly number[]).includes(v),
  );
  if (!remoteSupported || remoteSupported.length === 0) {
    return local.includes(1) ? 1 : 1;
  }
  const common = local.filter((v) => remoteSupported.includes(v));
  if (common.length === 0) return 1;
  return Math.max(...common) as TransferVersion;
}

export type DecodedTransferFrame =
  | { version: 2; frame: TransferFrameV2 }
  | { version: 1; frame: P2pFrame };

/**
 * 按帧头分派解码。unknown 帧直接返回错误码，不做启发式重试。
 * 注意：调用方若已知道对端版本，应直接调用对应 codec，避免把 WS 隧道
 * v1 帧误当成 P2P v1 帧解析。
 */
export function decodeTransferFrameByVersion(input: Uint8Array): DecodedTransferFrame {
  const detected = detectTransferFrameKind(input);
  if (detected.family === 'v2') {
    return { version: 2, frame: decodeTransferFrameV2(input) };
  }
  if (detected.family === 'p2p-v1') {
    return { version: 1, frame: decodeP2pFrame(input) };
  }
  throw new UnsupportedTransferFrameError('UNKNOWN_FRAME_VERSION', '无法识别的传输帧');
}

export class UnsupportedTransferFrameError extends Error {
  readonly code: TransferV2ErrorCode;

  constructor(code: TransferV2ErrorCode, message: string) {
    super(message);
    this.name = 'UnsupportedTransferFrameError';
    this.code = code;
  }
}

/** 兼容矩阵：供文档与测试断言使用（不改动运行时行为） */
export const TRANSFER_VERSION_MATRIX = {
  1: { frames: ['p2p-v1', 'ws-tunnel-v1'], acks: 'none', checkpoint: 'file-size' },
  2: { frames: ['frame-v2'], acks: ['received', 'written', 'checkpointed', 'committed'], checkpoint: 'journal' },
} as const;
