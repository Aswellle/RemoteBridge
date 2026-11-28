/**
 * 增量 SHA-256（纯 TypeScript，无 Node/DOM 依赖）。
 *
 * 浏览器没有流式 Web Crypto API：`crypto.subtle.digest` 只能对已经完整读入
 * 内存的 BufferSource 计算摘要，大文件会额外占用一整份文件大小的内存。
 * 上传完整性校验需要在读取文件分块的过程中增量计算，因此这里提供一个小型
 * 增量实现，Web 端和桌面端都可以直接复用。
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const INITIAL_STATE = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const BLOCK_SIZE = 64;

function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

function writeUint32BE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

export class Sha256 {
  private readonly state = new Uint32Array(INITIAL_STATE);
  private readonly buffer = new Uint8Array(BLOCK_SIZE);
  private readonly words = new Uint32Array(64);
  private bufferLength = 0;
  private bytesHashed = 0;
  private finished = false;

  /** 追加一段数据；可重复调用，等价于对拼接后的完整数据做一次哈希 */
  update(data: Uint8Array | ArrayBuffer): this {
    if (this.finished) {
      throw new Error('Sha256: update() after digest()');
    }
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.bytesHashed += bytes.length;

    let offset = 0;
    if (this.bufferLength > 0) {
      const needed = BLOCK_SIZE - this.bufferLength;
      const copied = Math.min(needed, bytes.length);
      this.buffer.set(bytes.subarray(0, copied), this.bufferLength);
      this.bufferLength += copied;
      offset += copied;
      if (this.bufferLength === BLOCK_SIZE) {
        this.compress(this.buffer, 0);
        this.bufferLength = 0;
      }
    }

    while (offset + BLOCK_SIZE <= bytes.length) {
      this.compress(bytes, offset);
      offset += BLOCK_SIZE;
    }

    if (offset < bytes.length) {
      this.buffer.set(bytes.subarray(offset), 0);
      this.bufferLength = bytes.length - offset;
    }
    return this;
  }

  /** 返回 32 字节摘要；调用后实例不可再 update */
  digest(): Uint8Array {
    if (this.finished) {
      throw new Error('Sha256: digest() already called');
    }
    this.finished = true;

    const buffer = this.buffer;
    buffer[this.bufferLength++] = 0x80;
    if (this.bufferLength > 56) {
      buffer.fill(0, this.bufferLength);
      this.compress(buffer, 0);
      this.bufferLength = 0;
    }
    buffer.fill(0, this.bufferLength, 56);

    // 64 位大端位长度。文件大小远小于 2^53，bytes*8 仍在安全整数范围内；
    // ToUint32 对安全整数按模 2^32 截断，正好得到低 32 位。
    const bitsHi = Math.floor(this.bytesHashed / 0x20000000) >>> 0;
    const bitsLo = (this.bytesHashed * 8) >>> 0;
    writeUint32BE(buffer, 56, bitsHi);
    writeUint32BE(buffer, 60, bitsLo);
    this.compress(buffer, 0);

    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i++) {
      writeUint32BE(out, i * 4, this.state[i]);
    }
    return out;
  }

  /** 返回小写十六进制摘要 */
  digestHex(): string {
    const bytes = this.digest();
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
  }

  private compress(data: Uint8Array, offset: number): void {
    const w = this.words;

    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((data[j] << 24) | (data[j + 1] << 16) | (data[j + 2] << 8) | data[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
      const s1 = (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this.state[0];
    let b = this.state[1];
    let c = this.state[2];
    let d = this.state[3];
    let e = this.state[4];
    let f = this.state[5];
    let g = this.state[6];
    let h = this.state[7];

    for (let i = 0; i < 64; i++) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + K[i] + w[i]) >>> 0;
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.state[0] = (this.state[0] + a) >>> 0;
    this.state[1] = (this.state[1] + b) >>> 0;
    this.state[2] = (this.state[2] + c) >>> 0;
    this.state[3] = (this.state[3] + d) >>> 0;
    this.state[4] = (this.state[4] + e) >>> 0;
    this.state[5] = (this.state[5] + f) >>> 0;
    this.state[6] = (this.state[6] + g) >>> 0;
    this.state[7] = (this.state[7] + h) >>> 0;
  }
}

/** 创建一个空的增量 SHA-256 实例 */
export function createSha256(): Sha256 {
  return new Sha256();
}

/** 一次性计算 SHA-256（小数据用；大文件请使用增量实例） */
export function sha256Hex(data: Uint8Array | ArrayBuffer): string {
  return new Sha256().update(data).digestHex();
}
