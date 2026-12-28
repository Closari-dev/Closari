// Trusted-proxy CIDRs (spec D9, the M5a D42 rule). IPv4, IPv6 and IPv4-mapped IPv6.
export type Cidr = { v6: boolean; base: bigint; bits: number };

function v4(ip: string): bigint | null {
  const p = ip.split(".");
  if (p.length !== 4) return null;
  let n = 0n;
  for (const x of p) {
    if (!/^\d{1,3}$/.test(x)) return null;
    const v = Number(x);
    if (v > 255) return null;
    n = (n << 8n) | BigInt(v);
  }
  return n;
}

function v6(ip: string): bigint | null {
  let s = ip;
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  if (s.includes(".")) {
    const at = s.lastIndexOf(":");
    const tail = v4(s.slice(at + 1));
    if (tail === null) return null;
    s = `${s.slice(0, at + 1)}${(tail >> 16n).toString(16)}:${(tail & 0xffffn).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill("0"), ...tail];
  let n = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    n = (n << 16n) | BigInt(Number.parseInt(g, 16));
  }
  return n;
}

/** "::ffff:127.0.0.1" → "127.0.0.1"; anything else is only trimmed. */
export function normalizeIp(ip: string): string {
  const s = ip.trim();
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s);
  return m ? (m[1] as string) : s;
}

/** An address as a number; null when it is none. */
export function bigOf(ip: string): { v6: boolean; n: bigint } | null {
  const a4 = v4(ip);
  if (a4 !== null) return { v6: false, n: a4 };
  const a6 = v6(ip);
  return a6 === null ? null : { v6: true, n: a6 };
}

/** True when the text is a plain IPv4 or IPv6 address (no port, no list). */
export function isIp(s: string): boolean {
  const t = s.trim();
  return v4(t) !== null || v6(t) !== null;
}

export function parseCidr(s: string): Cidr | null {
  const [addr, bitsText, extra] = s.trim().split("/");
  if (!addr || bitsText === undefined || extra !== undefined || !/^\d{1,3}$/.test(bitsText))
    return null;
  const bits = Number(bitsText);
  const a4 = v4(addr);
  if (a4 !== null) return bits <= 32 ? { v6: false, base: a4, bits } : null;
  const a6 = v6(addr);
  if (a6 !== null) return bits <= 128 ? { v6: true, base: a6, bits } : null;
  return null;
}

export function inCidrs(ip: string, cidrs: readonly Cidr[]): boolean {
  const n = normalizeIp(ip);
  const a4 = v4(n);
  const a6 = a4 === null ? v6(n) : null;
  if (a4 === null && a6 === null) return false;
  for (const c of cidrs) {
    const addr = c.v6 ? a6 : a4;
    if (addr === null) continue;
    const shift = BigInt((c.v6 ? 128 : 32) - c.bits);
    if (addr >> shift === c.base >> shift) return true;
  }
  return false;
}
