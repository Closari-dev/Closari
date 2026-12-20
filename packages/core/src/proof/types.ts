// The proof bundle (spec §6.6): what the indexer serves for a settled day, and what anyone can re-check offline.
import type { Address, Hex } from "viem";
import type { KindName, StateName, TierName, VoidReasonName } from "../settlement/enums.ts";

export type DecodedPrice = {
  format: "mock" | "accumulator";
  feedId: Hex;
  price: string;
  conf: string;
  expo: number;
  publishTime: number;
  prevPublishTime: number;
};
export type Submission = {
  tx: Hex;
  block: number;
  sender: Address;
  tier: TierName;
  price8: string;
  conf8: string;
  publishTime: number | null;
  updateFeeWei: string | null;
  updateData: Hex[] | null;
  decoded: DecodedPrice | null;
  source: "calldata" | "trace" | "unavailable";
  reason?: string;
};
export type SideResult = {
  final: boolean;
  tier: TierName;
  /** null only when no price was ever submitted (dayVoid NO_PRICE, tier NONE): no zero stands in for it. */
  price8: string | null;
  conf8: string | null;
  publishTime: number | null;
  firstSubmitTs: number | null;
  dayVoid: VoidReasonName;
  finalKind: string | null;
  finalTx: Hex | null;
  submissions: Submission[];
};
export type CrossCheckInfo = {
  available: boolean;
  roundId: string | null;
  answer8: string | null;
  updatedAt: number | null;
  fresh: boolean;
  /** uint, decimal string (D30). */
  diffBps: string | null;
};
export type Recomputed = {
  state: "RESOLVED" | "VOIDED";
  winner: number | null;
  voidReason: VoidReasonName | null;
  matches: boolean | null;
};
export type BundleMarket = {
  address: Address;
  kind: KindName;
  edges8: string[];
  state: StateName;
  winner: number | null;
  voidReason: VoidReasonName | null;
  voidPricesWad: string[];
  settlePrice8: string | null;
  recomputed: Recomputed | null;
};
export type Verification = {
  level: 0 | 1 | 2 | 3;
  ok: boolean;
  checks: Record<string, boolean>;
  notes: string[];
  /** null: no recompute ran (a malformed bundle). */
  recomputeOk: boolean | null;
  verifier: string;
  verifiedAtBlock: number;
  /** trustFingerprint() when verified: a bundle verified under other pinned trust is re-verified. */
  trust?: string;
};
export type Bundle = {
  token: Address;
  ticker: string;
  dayId: number;
  date: string;
  pythId: Hex;
  clFeed: Address;
  multiplierSnapshot: string;
  refPrice8: string;
  openTs: number;
  closeTs: number;
  close: SideResult;
  crossCheck: CrossCheckInfo;
  open: SideResult | null;
  markets: BundleMarket[];
  verification: Verification | null;
};
