/** `0x` + whole bytes of hex (either case). Buffer.from(hex) silently truncates bad input, so check it beforehand. */
export function hexBytes(v: string, length?: number): Buffer {
  if (typeof v !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(v))
    throw new TypeError("expected 0x-prefixed hex of whole bytes");
  const b = Buffer.from(v.slice(2), "hex");
  if (length !== undefined && b.length !== length)
    throw new TypeError(`expected ${length} bytes, got ${b.length}`);
  return b;
}
