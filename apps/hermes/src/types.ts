export type Hex = `0x${string}`;

/** ISettlementOracle.Tier values. */
export const Tier = { NONE: 0, C: 1, B: 2, A: 3 } as const;
export type TierValue = 1 | 2 | 3;
export type Side = "open" | "close";

export type PriceUpdate = {
  updateData: Hex[];
  price: bigint;
  conf: bigint;
  expo: number;
  publishTime: number;
  /** The feed's previous publish time; -1 when Hermes does not report it (the chain then decides uniqueness). */
  prevPublishTime: number;
};

export interface UpdateFetcher {
  /** The first update with publishTime ≥ ts, or null when Hermes has none yet. */
  fetchUpdateAt(feedId: Hex, ts: number): Promise<PriceUpdate | null>;
}
