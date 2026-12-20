// Solidity enum orders: IMarketFactory.Kind, ILMSRMarket.State, ISettlementOracle.Tier and VoidReason.
export const KINDS = ["ABOVE", "RANGE", "UPDOWN"] as const;
export const STATES = ["TRADING", "RESOLVED", "VOIDED"] as const;
export const TIERS = ["NONE", "C", "B", "A"] as const;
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
] as const;
/** IMarketFactory MarketSkipped reasons (the M1 change log documents reason 5). */
export const SKIP_REASONS: Readonly<Record<number, string>> = {
  1: "STRIKE_COLLAPSED",
  2: "B_OUT_OF_RANGE",
  3: "POOL_REFUSED",
  4: "NO_RANGE_EDGE",
  5: "UPDOWN_AFTER_OPEN",
};

export type KindName = (typeof KINDS)[number];
export type StateName = (typeof STATES)[number];
export type TierName = (typeof TIERS)[number];
export type VoidReasonName = (typeof VOID_REASONS)[number];

export const Tier = { NONE: 0, C: 1, B: 2, A: 3 } as const;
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
} as const;

function pick<T extends readonly string[]>(list: T, n: number, what: string): T[number] {
  const v = list[n];
  if (v === undefined) throw new RangeError(`unknown ${what} ${n}`);
  return v;
}
export const kindName = (n: number): KindName => pick(KINDS, n, "kind");
export const stateName = (n: number): StateName => pick(STATES, n, "state");
export const tierName = (n: number): TierName => pick(TIERS, n, "tier");
export const voidReasonName = (n: number): VoidReasonName => pick(VOID_REASONS, n, "void reason");
export function skipReasonName(n: number): string {
  const v = SKIP_REASONS[n];
  if (v === undefined) throw new RangeError(`unknown skip reason ${n}`);
  return v;
}
