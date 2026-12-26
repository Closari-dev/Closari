import { chain } from "@closari/core";
// Whole units at the tool boundary, base units on the wire (spec D5). Display values are display only (spec §6).
export const BASE_DECIMALS = 6;
const SCALE = 10n ** 6n;
const WAD = 10n ** 18n;
export const AMOUNT_RE = /^\d{1,30}(\.\d{1,6})?$/;

export class UnitError extends Error {
  constructor(
    readonly field: string,
    readonly issue: string,
  ) {
    super(`${field}: ${issue}`);
    this.name = "UnitError";
  }
}

/** "2.5" → 2_500_000n. Digits with at most 6 decimals; no sign, exponent or separators. */
export function toBase(field: string, v: string, opts: { positive?: boolean } = {}): bigint {
  const s = v.trim();
  const m = /^(\d{1,30})(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) {
    const issue = /^\d+\.\d{7,}$/.test(s)
      ? "at most 6 decimals"
      : "a decimal number of whole units, such as 100 or 2.5";
    throw new UnitError(field, issue);
  }
  const n = BigInt(m[1] as string) * SCALE + BigInt((m[2] ?? "").padEnd(6, "0"));
  if (opts.positive && n === 0n) throw new UnitError(field, "must be more than zero");
  return n;
}

/** 2_500_000n → "2.5" (trailing zeros trimmed). */
export function fromBase(v: bigint | string): string {
  const n = BigInt(v);
  const frac = (n % SCALE).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${n / SCALE}.${frac}` : (n / SCALE).toString();
}

/** USDC with 2 decimals; below 10 USDC with up to 4, because a cent is much of a small trade; below 0.01 with 6. Truncated. */
export function usdg(v: bigint | string): string {
  const n = BigInt(v);
  const frac = (n % SCALE).toString().padStart(6, "0");
  if (n > 0n && n < 10_000n) return `${n / SCALE}.${frac} ${chain.COIN.symbol}`;
  const more = n < 10n * SCALE ? frac.slice(2, 4).replace(/0+$/, "") : "";
  return `${n / SCALE}.${frac.slice(0, 2)}${more} ${chain.COIN.symbol}`;
}

/** A WAD price as an implied chance with 4 decimals, truncated. */
export function chance(wad: bigint | string): string {
  const n = BigInt(wad);
  return `${n / WAD}.${((n % WAD) / 10n ** 14n).toString().padStart(4, "0")}`;
}

export const isoTime = (ts: number): string => new Date(ts * 1_000).toISOString();

/** Whole units of a token with `decimals` (LP shares, CLSR): "2.5" → 2.5 × 10^decimals. At most `decimals` (and 18)
 *  decimals; no sign, exponent or separators. */
export const UNITS_RE = /^\d{1,30}(\.\d{1,18})?$/;
export function toUnits(
  field: string,
  v: string,
  decimals: number,
  opts: { positive?: boolean } = {},
): bigint {
  const s = v.trim();
  const m = /^(\d{1,30})(?:\.(\d{1,18}))?$/.exec(s);
  if (!m) throw new UnitError(field, "a decimal number of whole units, such as 100 or 2.5");
  const frac = m[2] ?? "";
  if (frac.length > decimals) throw new UnitError(field, `at most ${decimals} decimals`);
  const n =
    BigInt(m[1] as string) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
  if (opts.positive && n === 0n) throw new UnitError(field, "must be more than zero");
  return n;
}

/** Base units of a token with `decimals` → whole units (trailing zeros trimmed). */
export function fromUnits(v: bigint | string, decimals: number): string {
  const n = BigInt(v);
  const scale = 10n ** BigInt(decimals);
  const frac = decimals ? (n % scale).toString().padStart(decimals, "0").replace(/0+$/, "") : "";
  return frac ? `${n / scale}.${frac}` : (n / scale).toString();
}
