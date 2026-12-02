/**
 * Spike-only browser shim for @remotebridge/shared.
 * Re-exports only the browser-safe runtime symbols used by lib/peer/*,
 * avoiding Node-only modules (security/path/hash) in the full barrel.
 */
export { BaseTransferTransport, TransferTransportError } from '../packages/shared/src/transfer/transport';
export { encodeP2pFrame, decodeP2pFrame } from '../packages/shared/src/transfer/p2p-frame-codec';
export { WSMessageType } from '../packages/shared/src/ws-types';
