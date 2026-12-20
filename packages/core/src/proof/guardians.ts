// Trust anchors for level 3: the guardian sets (keys and expiry), data sources and quorum rule of the Wormhole
// contract that Pyth on 4663 verifies VAAs with. Pinned in guardian-sets.json by scripts/guardian-sets.ts (public
// data, read and measured from the chain's own receiver).
import type { Address, Hex } from "viem";
import { PYTH_ACCUMULATOR_EMITTER, PYTHNET_CHAIN_ID } from "./accumulator.ts";
import data from "./guardian-sets.json";

export type GuardianSets = Readonly<Record<number, readonly Address[]>>;
/** A (chain, emitter) pair Pyth accepts VAAs from (PythGetters.validDataSources). */
export type DataSource = { chain: number; emitter: Hex };
/** `two-thirds`: Wormhole core, floor(2n/3) + 1. `majority`: floor(n/2) + 1, measured on Pyth's own receiver on
 *  chain 1 in December 2026. Whichever rule is pinned was measured on the chain's receiver: level 3 is the check the
 *  chain runs, nothing stronger. */
export type QuorumRule = "two-thirds" | "majority";
/** `expiry`: a guardian set's expirationTime by index (0 for the current set, which never expires). */
export type TrustAnchors = {
  sources: readonly DataSource[];
  quorum: QuorumRule;
  expiry?: Readonly<Record<number, number>>;
};

/** One pinned set as the script writes it: `count` is the key count the chain returned. */
export type PinnedSet = { keys: string[]; count: number; expirationTime: number };
export type PinnedFile = {
  sets: Record<string, PinnedSet>;
  dataSources?: { chain: number; emitter: string }[];
  quorum?: QuorumRule | null;
};

/** Problems in a guardian-set file: a non-integer index, a count below 1 or different from the keys listed (a
 *  truncated file), a repeated or malformed key, a bad expiry, data source or quorum. */
export function pinnedFileErrors(f: PinnedFile): string[] {
  const out: string[] = [];
  for (const [i, s] of Object.entries(f.sets)) {
    if (!/^\d+$/.test(i)) out.push(`set ${i}: index is not an integer`);
    if (!Number.isInteger(s.count) || s.count < 1)
      out.push(`set ${i}: count ${s.count} is below 1`);
    if (!Array.isArray(s.keys) || s.keys.length !== s.count)
      out.push(`set ${i}: ${s.keys?.length} keys listed, ${s.count} declared`);
    else {
      if (new Set(s.keys.map((k) => k.toLowerCase())).size !== s.keys.length)
        out.push(`set ${i}: repeated key`);
      if (!s.keys.every((k) => /^0x[0-9a-fA-F]{40}$/.test(k))) out.push(`set ${i}: malformed key`);
    }
    if (!Number.isInteger(s.expirationTime) || s.expirationTime < 0)
      out.push(`set ${i}: expirationTime ${s.expirationTime}`);
  }
  for (const d of f.dataSources ?? [])
    if (!Number.isInteger(d.chain) || !/^0x[0-9a-fA-F]{64}$/.test(d.emitter))
      out.push(`data source ${JSON.stringify(d)}`);
  if (f.quorum != null && f.quorum !== "two-thirds" && f.quorum !== "majority")
    out.push(`quorum ${f.quorum}`);
  return out;
}

export const PINNED: PinnedFile = data as PinnedFile;

/** Public guardian addresses read from the Wormhole contract Pyth uses on 4663 (scripts/guardian-sets.ts). */
export const GUARDIAN_SETS: GuardianSets = Object.fromEntries(
  Object.entries(PINNED.sets).map(([k, v]) => [Number(k), v.keys as Address[]]),
);

/** expirationTime of each pinned set, re-read on every script run. */
export const GUARDIAN_EXPIRY: Readonly<Record<number, number>> = Object.fromEntries(
  Object.entries(PINNED.sets).map(([k, v]) => [Number(k), v.expirationTime]),
);

/** The pinned data sources, quorum rule and expiries; until they are pinned, Pythnet's emitter and Wormhole's 2/3
 *  rule. */
export const PYTH_TRUST: TrustAnchors = {
  sources: PINNED.dataSources?.length
    ? PINNED.dataSources.map((s) => ({ chain: s.chain, emitter: s.emitter.toLowerCase() as Hex }))
    : [{ chain: PYTHNET_CHAIN_ID, emitter: PYTH_ACCUMULATOR_EMITTER }],
  quorum: PINNED.quorum ?? "two-thirds",
  expiry: GUARDIAN_EXPIRY,
};

/** Signatures a VAA needs from a set of `n` guardians. */
export function quorum(n: number, rule: QuorumRule): number {
  return rule === "majority" ? Math.floor(n / 2) + 1 : Math.floor((2 * n) / 3) + 1;
}
