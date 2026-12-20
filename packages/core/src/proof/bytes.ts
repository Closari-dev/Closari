// Core stays browser-safe: no Buffer, no node: imports.

/** Big-endian reader for Pyth and Wormhole wire formats. Throws RangeError past the end. */
export class ByteReader {
  private o = 0;
  private readonly v: DataView;
  constructor(readonly b: Uint8Array) {
    this.v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  get offset(): number {
    return this.o;
  }
  get remaining(): number {
    return this.b.length - this.o;
  }
  private need(n: number) {
    if (this.o + n > this.b.length)
      throw new RangeError(`read of ${n} bytes past the end at ${this.o}`);
  }
  u8(): number {
    this.need(1);
    return this.v.getUint8(this.o++);
  }
  u16(): number {
    this.need(2);
    const x = this.v.getUint16(this.o);
    this.o += 2;
    return x;
  }
  u32(): number {
    this.need(4);
    const x = this.v.getUint32(this.o);
    this.o += 4;
    return x;
  }
  i32(): number {
    this.need(4);
    const x = this.v.getInt32(this.o);
    this.o += 4;
    return x;
  }
  u64(): bigint {
    this.need(8);
    const x = this.v.getBigUint64(this.o);
    this.o += 8;
    return x;
  }
  i64(): bigint {
    this.need(8);
    const x = this.v.getBigInt64(this.o);
    this.o += 8;
    return x;
  }
  bytes(n: number): Uint8Array {
    this.need(n);
    const x = this.b.slice(this.o, this.o + n);
    this.o += n;
    return x;
  }
  rest(): Uint8Array {
    return this.bytes(this.remaining);
  }
}

/** `0x`-prefixed (or bare) hex to bytes. Throws RangeError on odd length or a non-hex digit. */
export const hexToU8 = (h: string): Uint8Array => {
  const s = h.startsWith("0x") ? h.slice(2) : h;
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) throw new RangeError("not hex bytes");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
};
export const u8ToHex = (b: Uint8Array): `0x${string}` =>
  `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
export const equalBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((x, i) => x === b[i]);
