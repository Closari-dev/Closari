import type { ApiConfig } from "./config.ts";

export type ClientInfo = {
  ip: string;
  country: string | null;
  region: string | null;
  asn: string | null;
  trusted: boolean;
  apiKey: string | null;
};
type Cidr = { v6: boolean; base: bigint; bits: number };

function ipToBig(ip: string): { v6: boolean; n: bigint } | null {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  const s = mapped ? (mapped[1] as string) : ip;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) {
    const p = s.split(".").map(Number);
    if (p.some((x) => x > 255)) return null;
    return { v6: false, n: p.reduce((a, x) => (a << 8n) | BigInt(x), 0n) };
  }
  if (!s.includes(":")) return null;
  const [head, tail] = s.split("::") as [string, string | undefined];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  if (tail !== undefined && h.length + t.length > 7) return null;
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  if (groups.length !== 8) return null;
  if (groups.some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  return {
    v6: true,
    n: groups.reduce((a, g) => (a << 16n) | BigInt(Number.parseInt(g, 16)), 0n),
  };
}

/**
 * The identity a rate limit counts: an IPv4 address as it is, an IPv6 client by its /64 (one host typically holds a
 * whole /64, so rotating within it must not mint fresh buckets). Anything unparsable is used verbatim.
 */
export function rateIdOf(ip: string): string {
  const x = ipToBig(ip);
  if (!x) return ip;
  if (!x.v6) return `v4:${x.n.toString(16)}`;
  return `v6:${(x.n >> 64n).toString(16)}/64`;
}

export function parseCidr(c: string): Cidr | null {
  const [ip, b] = c.split("/") as [string, string | undefined];
  const x = ipToBig(ip);
  if (!x) return null;
  const width = x.v6 ? 128 : 32;
  if (b !== undefined && !/^\d{1,3}$/.test(b)) return null;
  const bits = b === undefined ? width : Number(b);
  if (!Number.isInteger(bits) || bits < 0 || bits > width) return null;
  return { v6: x.v6, base: x.n >> BigInt(width - bits), bits };
}

export function inCidrs(ip: string, cidrs: readonly string[]): boolean {
  const x = ipToBig(ip);
  if (!x) return false;
  return cidrs.some((c) => {
    const r = parseCidr(c);
    return !!r && r.v6 === x.v6 && x.n >> BigInt((x.v6 ? 128 : 32) - r.bits) === r.base;
  });
}

const header = (req: Request, name?: string) => {
  const v = name ? req.headers.get(name)?.trim() : undefined;
  return v ? v : null;
};

const validIp = (v: string | null) => (v && ipToBig(v) ? v : null);
/** A well-formed X-Real-IP, or null. Used only from a trusted peer. */
export const realIpOf = (req: Request): string | null => validIp(header(req, "x-real-ip"));

/** D42: proxy headers (client IP, country, region, ASN) count only from a peer in TRUSTED_PROXY_CIDRS. */
export function clientInfo(
  req: Request,
  peer: string,
  cfg: Pick<ApiConfig, "trustedProxyCidrs" | "countryHeader" | "regionHeader" | "asnHeader">,
): ClientInfo {
  const trusted = inCidrs(peer, cfg.trustedProxyCidrs);
  // X-Real-IP only, as the documented proxy sets it. X-Forwarded-For is client-appendable, so it is not used.
  const fwd = trusted ? realIpOf(req) : null;
  // The scheme is case-insensitive (RFC 9110); the key itself is not.
  const m = /^bearer(?:\s+(.*))?$/i.exec((req.headers.get("authorization") ?? "").trim());
  return {
    ip: fwd ?? peer,
    country: trusted ? (header(req, cfg.countryHeader)?.toUpperCase() ?? null) : null,
    region: trusted ? (header(req, cfg.regionHeader)?.toUpperCase() ?? null) : null,
    asn: trusted ? (header(req, cfg.asnHeader)?.replace(/^AS/i, "") ?? null) : null,
    trusted,
    apiKey: m ? (/^cls_[A-Za-z0-9_-]{43}$/.test(m[1] ?? "") ? (m[1] as string) : "invalid") : null,
  };
}
