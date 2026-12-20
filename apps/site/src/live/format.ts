export const WAD = 10n ** 18n;
export const UNIT = 10n ** 6n; // USDG and shares, 6 decimals
export const MINUS = "−";

function group(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Round abs / 10^scale to dp places, half away from zero; returns [whole, fraction]. */
function fixed(abs: bigint, scale: number, dp: number): [string, string] {
  const drop = scale - dp;
  let q = abs;
  if (drop > 0) {
    const div = 10n ** BigInt(drop);
    q = abs / div;
    if (abs % div >= div / 2n) q += 1n;
  } else if (drop < 0) {
    q = abs * 10n ** BigInt(-drop);
  }
  const s = q.toString().padStart(dp + 1, "0");
  return [s.slice(0, s.length - dp), s.slice(s.length - dp)];
}

function decimal(value: bigint, scale: number, dp: number): string {
  const neg = value < 0n;
  const [whole, frac] = fixed(neg ? -value : value, scale, dp);
  const body = group(whole) + (dp > 0 ? `.${frac}` : "");
  const zero = /^[0.,]*$/.test(body);
  return (neg && !zero ? MINUS : "") + body;
}

export function formatUnits6(base: bigint, dp = 2): string {
  return decimal(base, 6, dp);
}

export function formatUsdg(base: bigint, dp = 2): string {
  return `${formatUnits6(base, dp)} USDG`;
}

export function formatShares(base: bigint): string {
  const neg = base < 0n;
  const abs = neg ? -base : base;
  const whole = (abs / UNIT).toString();
  const frac = (abs % UNIT).toString().padStart(6, "0").replace(/0+$/, "");
  return (neg ? MINUS : "") + group(whole) + (frac ? `.${frac}` : "");
}

export function wadToCents(wad: bigint, dp = 1): string {
  return `${decimal(wad * 100n, 18, dp)}¢`;
}

export function wadToPct(wad: bigint, dp = 1): string {
  return `${decimal(wad * 100n, 18, dp)}%`;
}

export function price8ToUsd(p8: bigint): string {
  return `$${decimal(p8, 8, 2)}`;
}

export function bpsToPct(bps: number | bigint, dp = 2): string {
  return `${decimal(BigInt(bps), 2, dp)}%`;
}

export function changePct(fromWad: bigint, toWad: bigint, dp = 2): string {
  if (fromWad === 0n) return `${decimal(0n, 0, dp)}%`;
  const percentWad = ((toWad - fromWad) * WAD * 100n) / fromWad;
  const text = decimal(percentWad, 18, dp);
  if (/^[0.]*$/.test(text)) return `${text}%`;
  return `${text.startsWith(MINUS) ? "" : "+"}${text}%`;
}

/** A change the API reports in basis points: "+0.41%", "\u22120.12%", "0.00%", or "\u2014" when null. */
export function bpsChange(bps: number | null): string {
  if (bps === null) return "\u2014";
  if (bps === 0) return "0.00%";
  return `${bps > 0 ? "+" : ""}${bpsToPct(bps)}`;
}

const etFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function etFields(ts: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of etFormat.formatToParts(new Date(ts * 1000))) out[p.type] = p.value;
  return out;
}

export function etTime(ts: number): string {
  const f = etFields(ts);
  return `${f.hour}:${f.minute} ET`;
}

export function etDateTime(ts: number): string {
  const f = etFields(ts);
  return `${f.year}-${f.month}-${f.day} ${f.hour}:${f.minute} ET`;
}

export function parseWholeShares(input: string): bigint | null {
  if (!/^[0-9]+$/.test(input)) return null;
  const n = BigInt(input);
  if (n < 1n || n > 1_000_000n) return null;
  return n * UNIT;
}

/** A positive decimal amount with at most `decimals` places, in base units; null otherwise. */
export function parseAmount(input: string, decimals: number): bigint | null {
  if (!/^[0-9]*\.?[0-9]*$/.test(input)) return null;
  const [whole = "", frac = ""] = input.split(".");
  if (whole === "" && frac === "") return null;
  if (frac.length > decimals) return null;
  const v =
    BigInt(whole || "0") * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
  return v > 0n ? v : null;
}

export function parseUsdg(input: string): bigint | null {
  return parseAmount(input, 6);
}

/** $CLSR has 18 decimals. */
export const CLSR_DECIMALS = 18;

export function parseClsr(input: string): bigint | null {
  return parseAmount(input, CLSR_DECIMALS);
}

export function formatClsr(base: bigint, dp = 2): string {
  return `${decimal(base, CLSR_DECIMALS, dp)} CLSR`;
}

/** The exact amount, trailing zeros dropped: for filling an input with a balance. */
export function plainUnits(base: bigint, decimals: number): string {
  const one = 10n ** BigInt(decimals);
  const frac = (base % one).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${base / one}${frac ? `.${frac}` : ""}`;
}

export function shortAddress(a: string): string {
  return a.length <= 12 ? a : `${a.slice(0, 6)}…${a.slice(-4)}`;
}

/** A transaction hash fit for an explorer link: 0x and 32 bytes of hex. Anything else renders as text. */
export function isTxHash(h: string | null | undefined): h is `0x${string}` {
  return typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h);
}
