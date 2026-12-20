import { units } from "@closari/core";
import type { Address } from "viem";
import type { ApiMarket, Kind, MarketState } from "./api/types.ts";
import { price8ToUsd } from "./format.ts";

export type Format = "Strike" | "Range" | "Up/down";
export const FORMAT_OF: Readonly<Record<Kind, Format>> = {
  ABOVE: "Strike",
  RANGE: "Range",
  UPDOWN: "Up/down",
};
export const LEVELS: readonly number[] = [-500, -200, -100, 100, 200, 500];
const DEFAULT_LEVEL = 100;

export type MarketView = {
  address: Address;
  ticker: string;
  date: string;
  kind: Kind;
  format: Format;
  level: number | null; // ABOVE only, else null
  labels: string[];
  question: string;
  edges8: bigint[];
  strike8: bigint | null;
  refPrice8: bigint;
  shareEquivalent8: bigint | null; // display only
  pricesWad: bigint[];
  state: MarketState;
  haltTs: number;
  openTs: number;
  closeTs: number;
  winner: number | null;
  voidReason: string | null;
  rule: string;
};

const edgeOf = (m: ApiMarket): bigint => BigInt(m.edges8[0] ?? "0");

export function levelOf(m: ApiMarket, siblings: ApiMarket[]): number | null {
  if (m.kind !== "ABOVE") return null;
  const group = siblings.filter(
    (s) => s.kind === "ABOVE" && s.ticker === m.ticker && s.date === m.date,
  );
  group.sort((a, b) => (edgeOf(a) < edgeOf(b) ? -1 : edgeOf(a) > edgeOf(b) ? 1 : 0));
  const i = group.findIndex((s) => s.address === m.address);
  if (i >= 0 && group.length === LEVELS.length) return LEVELS[i] ?? null;
  // Partial set: derive the offset from the reference and accept only an exact level.
  const ref = BigInt(m.refPrice8);
  if (ref === 0n) return null;
  const bps = Number(((edgeOf(m) - ref) * 10_000n) / ref);
  return LEVELS.includes(bps) ? bps : null;
}

export function toMarketView(m: ApiMarket, siblings: ApiMarket[]): MarketView {
  const edges8 = m.edges8.map((e) => BigInt(e));
  const refPrice8 = BigInt(m.refPrice8);
  const mult = BigInt(m.multiplierSnapshot);
  let labels: string[];
  let question: string;
  let strike8: bigint | null = null;
  if (m.kind === "RANGE") {
    const p = edges8.map(price8ToUsd);
    labels = [
      `< ${p[0]}`,
      ...p.slice(0, -1).map((v, i) => `${v} – ${p[i + 1]}`),
      `≥ ${p[p.length - 1]}`,
    ];
    question = `Where will ${m.ticker} close?`;
  } else if (m.kind === "UPDOWN") {
    labels = ["Up", "Down"];
    question = `Will ${m.ticker} close above its open?`;
  } else {
    strike8 = edges8[0] ?? null;
    labels = ["Yes", "No"];
    question = `Will ${m.ticker} close above ${price8ToUsd(strike8 ?? 0n)}?`;
  }
  const basis = m.kind === "ABOVE" ? strike8 : refPrice8;
  return {
    address: m.address,
    ticker: m.ticker,
    date: m.date,
    kind: m.kind,
    format: FORMAT_OF[m.kind],
    level: levelOf(m, siblings),
    labels,
    question,
    edges8,
    strike8,
    refPrice8,
    shareEquivalent8: basis === null || mult === 0n ? null : units.shareEquivalent(basis, mult),
    pricesWad: m.pricesWad.map((p) => BigInt(p)),
    state: m.state,
    haltTs: m.haltTs,
    openTs: m.openTs,
    closeTs: m.closeTs,
    winner: m.winner,
    voidReason: m.voidReason,
    rule: m.rule,
  };
}

export function pickMarket(
  list: ApiMarket[],
  q: { ticker: string; format: Format; level: number | null; address: Address | null },
): ApiMarket | null {
  if (q.address !== null) {
    const a = q.address.toLowerCase();
    return list.find((m) => m.address.toLowerCase() === a) ?? null;
  }
  const same = list.filter((m) => m.ticker === q.ticker && FORMAT_OF[m.kind] === q.format);
  if (q.format !== "Strike") return same[0] ?? null;
  const want = q.level ?? DEFAULT_LEVEL;
  return same.find((m) => levelOf(m, list) === want) ?? null;
}
