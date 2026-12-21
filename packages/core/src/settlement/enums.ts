// Solidity enum orders: IMarketFactory.Kind, ILMSRMarket.State and ISettlementOracle.VoidReason.
/** UPDOWN is reserved (Chainlink settlement spec C11): the value keeps its number, no contract lists such a market. */
export const KINDS = ["ABOVE", "RANGE", "UPDOWN"] as const;
export const STATES = ["TRADING", "RESOLVED", "VOIDED"] as const;
export const VOID_REASONS = [
  "NONE",
  "CONF_WIDE",
  "DIVERGENCE",
  "TIE_ZONE",
  "CORP_ACTION",
  "ORACLE_PAUSED",
  "NO_PRICE",
  "NO_OPEN",
  "BAD_PRICE",
  "GUARDIAN",
  "STALE",
] as const;

export type KindName = (typeof KINDS)[number];
export type StateName = (typeof STATES)[number];
export type VoidReasonName = (typeof VOID_REASONS)[number];

/** Never emitted since the Chainlink settlement change (C10); their numbers are kept and the market rejects them. */
export const RETIRED_VOID_REASONS: ReadonlySet<VoidReasonName> = new Set<VoidReasonName>([
  "CONF_WIDE",
  "DIVERGENCE",
  "NO_OPEN",
]);

/** IMarketFactory MarketSkipped reasons. 5 is retired with UP/DOWN (never emitted); 6 is C14. */
export const SKIP_REASONS: Readonly<Record<number, string>> = {
  1: "STRIKE_COLLAPSED",
  2: "B_OUT_OF_RANGE",
  3: "POOL_REFUSED",
  4: "NO_RANGE_EDGE",
  5: "UPDOWN_AFTER_OPEN",
  6: "RANGE_BUCKET_NARROW",
};

export const VoidReason = {
  NONE: 0,
  CONF_WIDE: 1,
  DIVERGENCE: 2,
  TIE_ZONE: 3,
  CORP_ACTION: 4,
  ORACLE_PAUSED: 5,
  NO_PRICE: 6,
  NO_OPEN: 7,
  BAD_PRICE: 8,
  GUARDIAN: 9,
  STALE: 10,
} as const;

function pick<T extends readonly string[]>(list: T, n: number, what: string): T[number] {
  const v = list[n];
  if (v === undefined) throw new RangeError(`unknown ${what} ${n}`);
  return v;
}
export const kindName = (n: number): KindName => pick(KINDS, n, "kind");
export const stateName = (n: number): StateName => pick(STATES, n, "state");
export const voidReasonName = (n: number): VoidReasonName => pick(VOID_REASONS, n, "void reason");
export function skipReasonName(n: number): string {
  const v = SKIP_REASONS[n];
  if (v === undefined) throw new RangeError(`unknown skip reason ${n}`);
  return v;
}
