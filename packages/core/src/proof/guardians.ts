// Trust anchors for level 3: the guardian sets, data sources and quorum rule of the Wormhole contract that Pyth on
// 4663 verifies VAAs with. Pinned in guardian-sets.json by scripts/guardian-sets.ts (public data).
import type { Address, Hex } from "viem";
import { PYTH_ACCUMULATOR_EMITTER, PYTHNET_CHAIN_ID } from "./accumulator.ts";
import data from "./guardian-sets.json";

export type GuardianSets = Readonly<Record<number, readonly Address[]>>;
/** A (chain, emitter) pair Pyth accepts VAAs from (PythGetters.validDataSources). */
export type DataSource = { chain: number; emitter: Hex };
/** `two-thirds`: Wormhole core, floor(2n/3) + 1. `majority`: floor(n/2) + 1, measured on Pyth's own receiver on
 *  chain 1 in December 2026. */
export type QuorumRule = "two-thirds" | "majority";
export type TrustAnchors = { sources: readonly DataSource[]; quorum: QuorumRule };

type Pinned = {
  sets: Record<string, string[]>;
  dataSources?: { chain: number; emitter: string }[];
  quorum?: QuorumRule | null;
};
const pinned = data as Pinned;

/** Public guardian addresses read from the Wormhole contract Pyth uses on 4663 (scripts/guardian-sets.ts). */
export const GUARDIAN_SETS: GuardianSets = Object.fromEntries(
  Object.entries(pinned.sets).map(([k, v]) => [Number(k), v as Address[]]),
);

/** The pinned data sources and quorum rule; until they are pinned, Pythnet's emitter and Wormhole's 2/3 rule. */
export const PYTH_TRUST: TrustAnchors = {
  sources: pinned.dataSources?.length
    ? pinned.dataSources.map((s) => ({ chain: s.chain, emitter: s.emitter.toLowerCase() as Hex }))
    : [{ chain: PYTHNET_CHAIN_ID, emitter: PYTH_ACCUMULATOR_EMITTER }],
  quorum: pinned.quorum ?? "two-thirds",
};

/** Signatures a VAA needs from a set of `n` guardians. */
export function quorum(n: number, rule: QuorumRule): number {
  return rule === "majority" ? Math.floor(n / 2) + 1 : Math.floor((2 * n) / 3) + 1;
}
