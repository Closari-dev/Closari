import type { Side, TierValue } from "@closari/hermes";
import type { Address, Hex } from "viem";

export type PriceRequest = {
  token: Address;
  pythId: Hex;
  side: Side;
  /** openTs or closeTs. */
  anchor: number;
  /** Only tiers at or above this are useful (a stored tier + 1 when improving). */
  minTier: TierValue;
  /** The day's listing reference, token terms, 8 decimals. */
  refPrice8: bigint;
};

export type PriceChoice = { tier: TierValue; updateData: Hex[]; price8?: bigint };

export interface PriceSource {
  readonly kind: "hermes" | "mock";
  select(req: PriceRequest): Promise<PriceChoice | null>;
  /** A fresh update for listDay's reference fallback (publishTime within 120 s of now). */
  latest(req: {
    token: Address;
    pythId: Hex;
    refPrice8: bigint;
    now: number;
  }): Promise<Hex[] | null>;
}
