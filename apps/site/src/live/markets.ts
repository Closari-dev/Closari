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
  /** By on-chain outcome index (see `outcomeLabels`); render with `outcomePicks`. */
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

/**
 * Outcome names by on-chain index, the order SettlementOracle._settle resolves to (core `marketOutcome`):
 * ABOVE [No, Yes] (1 when the close is above the strike), UPDOWN [Down, Up] (1 when the close is above the
 * open), RANGE ascending buckets (index k when k edges are below the close). Every quote, order, position and
 * winner uses these indexes; only the display order (`displayOrder`) differs.
 */
export function outcomeLabels(kind: Kind, edges8: readonly bigint[]): string[] {
  if (kind === "ABOVE") return ["No", "Yes"];
  if (kind === "UPDOWN") return ["Down", "Up"];
  const p = edges8.map(price8ToUsd);
  if (p.length === 0) return [];
  return [
    `< ${p[0]}`,
    ...p.slice(0, -1).map((v, i) => `${v} – ${p[i + 1]}`),
    `≥ ${p[p.length - 1]}`,
  ];
}

/** An outcome's name from the kind alone: Yes/No, Up/Down, or "Bucket N" (Range edges need the market). */
export function outcomeName(kind: Kind, outcome: number): string {
  if (kind === "RANGE") return `Bucket ${outcome + 1}`;
  return outcomeLabels(kind, [])[outcome] ?? `Outcome ${outcome + 1}`;
}

/** The on-chain indexes in the order shown: Yes before No, Up before Down, Range buckets ascending. */
export function displayOrder(kind: Kind, n: number): number[] {
  const asc = Array.from({ length: n }, (_, i) => i);
  return kind === "RANGE" ? asc : asc.reverse();
}

export type OutcomePick = { index: number; label: string; priceWad: bigint };

/** A view's outcomes in display order; `index` is the on-chain outcome every quote and order uses. */
export function outcomePicks(v: Pick<MarketView, "kind" | "labels" | "pricesWad">): OutcomePick[] {
  return displayOrder(v.kind, v.labels.length).map((index) => ({
    index,
    label: v.labels[index] ?? `Outcome ${index + 1}`,
    priceWad: v.pricesWad[index] ?? 0n,
  }));
}

export type OutcomeButton = OutcomePick & {
  key: string;
  pressed: boolean;
  /** Chooses this outcome's on-chain index (never the display position). */
  choose(): void;
};

/** The ticket's and ledger's outcome buttons: display order, each choosing its on-chain index. */
export function outcomeButtons(
  v: Pick<MarketView, "kind" | "labels" | "pricesWad">,
  selected: number,
  onChoose: (index: number) => void,
): OutcomeButton[] {
  return outcomePicks(v).map((p) => ({
    ...p,
    key: String(p.index),
    pressed: selected === p.index,
    choose: () => onChoose(p.index),
  }));
}

export function toMarketView(m: ApiMarket, siblings: ApiMarket[]): MarketView {
  const edges8 = m.edges8.map((e) => BigInt(e));
  const refPrice8 = BigInt(m.refPrice8);
  const mult = BigInt(m.multiplierSnapshot);
  const labels = outcomeLabels(m.kind, edges8);
  let question: string;
  let strike8: bigint | null = null;
  if (m.kind === "RANGE") {
    question = `Where will ${m.ticker} close?`;
  } else if (m.kind === "UPDOWN") {
    question = `Will ${m.ticker} close above its open?`;
  } else {
    strike8 = edges8[0] ?? null;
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
