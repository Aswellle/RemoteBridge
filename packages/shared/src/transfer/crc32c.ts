/**
 * CRC32C（Castagnoli）纯 TypeScript 实现。
 *
 * 只用于检测二进制帧的偶发损坏，不是认证机制：完整性最终由整文件
 * SHA-256 负责。浏览器与 Desktop 主进程共用，因此不依赖 Node Buffer。
 */

const POLY = 0x82f63b78; // 反射形式的 Castagnoli 多项式

const TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let value = i;
    for (let bit = 0; bit < 8; bit++) {
      value = (value & 1) !== 0 ? (value >>> 1) ^ POLY : value >>> 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

/** 计算 CRC32C；返回无符号 32 位整数。空输入返回 0。 */
export function crc32c(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = (TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
