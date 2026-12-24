import type { Address } from "viem";
import type { ApiMarket, Kind, MarketRule, MarketState } from "./api/types.ts";
import type { Shown } from "./chain/settings.ts";
import { price8ToUsd } from "./format.ts";

export type Format = "Strike" | "Range";
export const FORMAT_OF: Readonly<Record<Kind, Format>> = {
  ABOVE: "Strike",
  RANGE: "Range",
};
/** The factory's strike template (Chainlink settlement spec C13), in bps from the reference. */
export const LEVELS: readonly number[] = [-500, -300, -150, 150, 300, 500];
/** The launch: one strike at the price of the listing, and no range. The pool may grow into the others later. */
const AT_LISTING: readonly number[] = [0];
/** The templates by their number of strikes. */
const TEMPLATES: readonly (readonly number[])[] = [LEVELS, [-150, 150], AT_LISTING];
/** Every level that a link may name. */
export const LINK_LEVELS: readonly number[] = [...LEVELS, ...AT_LISTING];
/** The strike that a desk opens on when the day has it. */
export const DEFAULT_LEVEL = 150;

/** "+1.5%", or in words for the strike at the listing's price. */
export const levelText = (level: number): string =>
  level === 0 ? "at the price of the listing" : `${level > 0 ? "+" : "−"}${Math.abs(level / 100)}%`;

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
  /** The strike's share-price equivalent from the API (ABOVE only, display only). */
  shareEquivalent8: bigint | null;
  pricesWad: bigint[];
  /** The prices at the listing: what a tie, a dividend or a split pays. */
  openingWad: bigint[];
  /** The market's depth: what sizes fit it (live/size.ts). */
  bWad: bigint;
  state: MarketState;
  /** When the market was listed: its trading starts there. */
  createdTs: number;
  haltTs: number;
  openTs: number;
  closeTs: number;
  winner: number | null;
  voidReason: string | null;
  rule: MarketRule;
};

const edgeOf = (m: ApiMarket): bigint => BigInt(m.edges8[0] ?? "0");

export function levelOf(m: ApiMarket, siblings: ApiMarket[]): number | null {
  if (m.kind !== "ABOVE") return null;
  const group = siblings.filter(
    (s) => s.kind === "ABOVE" && s.ticker === m.ticker && s.date === m.date,
  );
  group.sort((a, b) => (edgeOf(a) < edgeOf(b) ? -1 : edgeOf(a) > edgeOf(b) ? 1 : 0));
  const i = group.findIndex((s) => s.address === m.address);
  // The API sends neither the reference price nor the template. A market's slot is its position in the template, the
  // strikes before the range, so a range market of the day, whatever its stock, tells how many strikes the template has.
  // Without one the highest slot of the day does.
  const day = siblings.filter((s) => s.date === m.date);
  const range = day.find((s) => s.kind === "RANGE");
  const strikes = range?.slot ?? Math.max(group.length, ...day.map((s) => s.slot + 1));
  const template =
    TEMPLATES.find((t) => t.length === strikes) ?? TEMPLATES.find((t) => t.length === group.length);
  if (i >= 0 && template?.length === group.length) return template[i] ?? null;
  // Partial set (a strike collapsed and was skipped): the slot alone. Without a range market the six strikes are taken
  // for the template, unless no slot of the day is past a smaller one's.
  return Number.isInteger(m.slot) ? ((template ?? LEVELS)[m.slot] ?? null) : null;
}

/**
 * Outcome names by on-chain index, the order SettlementOracle settles to (core `marketOutcome`):
 * ABOVE [No, Yes] (1 when the close is above the strike), RANGE ascending buckets (index k when k edges are below
 * the close). Every quote, order, position and winner uses these indexes; only the display order differs.
 */
export function outcomeLabels(kind: Kind, edges8: readonly bigint[]): string[] {
  if (kind === "ABOVE") return ["No", "Yes"];
  const p = edges8.map(price8ToUsd);
  if (p.length === 0) return [];
  return [
    `< ${p[0]}`,
    ...p.slice(0, -1).map((v, i) => `${v} – ${p[i + 1]}`),
    `≥ ${p[p.length - 1]}`,
  ];
}

/** An outcome's name from the kind alone: Yes/No, or "Bucket N" (Range edges need the market). */
export function outcomeName(kind: Kind, outcome: number): string {
  if (kind === "RANGE") return `Bucket ${outcome + 1}`;
  return outcomeLabels(kind, [])[outcome] ?? `Outcome ${outcome + 1}`;
}

/** The on-chain indexes in the order shown: Yes before No, Range buckets ascending. */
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
  const labels = outcomeLabels(m.kind, edges8);
  let question: string;
  let strike8: bigint | null = null;
  if (m.kind === "RANGE") {
    question = `Where will ${m.ticker} close?`;
  } else {
    strike8 = edges8[0] ?? null;
    question = `Will ${m.ticker} close above ${price8ToUsd(strike8 ?? 0n)}?`;
  }
  const eq = m.kind === "ABOVE" ? m.edgesShareEquivalent8[0] : undefined;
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
    shareEquivalent8: eq === undefined ? null : BigInt(eq),
    pricesWad: m.lastPricesWad.map((p) => BigInt(p)),
    openingWad: m.priorWad.map((p) => BigInt(p)),
    bWad: BigInt(m.bWad),
    state: m.state,
    createdTs: m.createdTs,
    haltTs: m.haltTs,
    openTs: m.openTs,
    closeTs: m.closeTs,
    winner: m.winner,
    voidReason: m.voidReason,
    rule: m.rule,
  };
}

/** What the screen says about a market, for the comparison with the chain (chain/settings.ts). */
export function shownOf(v: MarketView): Shown {
  const { ticker, date, kind, edges8, haltTs, openingWad } = v;
  return { ticker, date, kind, edges8, outcomes: v.labels.length, haltTs, openingWad };
}

export function pickMarket(
  list: ApiMarket[],
  q: { ticker: string; format: Format; level: number | null; address: Address | null },
): ApiMarket | null {
  if (q.address !== null) {
    const a = q.address.toLowerCase();
    return list.find((m) => m.address.toLowerCase() === a) ?? null;
  }
  // A stock with one market: every link to the stock leads there, also one with a format or a level of another day.
  const own = list.filter((m) => m.ticker === q.ticker);
  if (own.length === 1) return own[0] ?? null;
  const same = own.filter((m) => FORMAT_OF[m.kind] === q.format);
  if (q.format !== "Strike") return same[0] ?? null;
  const want = q.level ?? DEFAULT_LEVEL;
  const exact = same.find((m) => levelOf(m, list) === want) ?? null;
  if (exact || q.level !== null) return exact;
  // No level was asked for and the usual strike is not listed: the nearest one, not an empty desk.
  const far = (m: ApiMarket) => Math.abs((levelOf(m, list) ?? 10_000) - want);
  return [...same].sort((a, b) => far(a) - far(b))[0] ?? null;
}
