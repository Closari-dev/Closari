// Offline proof verifier (spec §6.7): re-checks a settlement's decisive Pyth update and recomputes the day.
// Browser-safe: crypto comes from viem only.
import { type Hex, recoverAddress } from "viem";
import {
  type KindName,
  VOID_REASONS,
  VoidReason,
  type VoidReasonName,
} from "../settlement/enums.ts";
import { to8, toTokenTerms, toTokenTermsConf } from "../settlement/price-math.ts";
import {
  type CloseResult,
  closeFromEvent,
  closeFromUpdate,
  marketOutcome,
  type OpenResult,
  type Side,
  tierWindow,
} from "../settlement/rules.ts";
import {
  ACCUMULATOR_MAJOR,
  isAccumulator,
  leafHash,
  parseAccumulatorUpdate,
  parsePayloadRoot,
  parsePriceMessage,
  rootMatches,
  VAA_VERSION,
  type Vaa,
  vaaDigest,
} from "./accumulator.ts";
import {
  GUARDIAN_SETS,
  type GuardianSets,
  PYTH_TRUST,
  quorum,
  type TrustAnchors,
} from "./guardians.ts";
import { decodeMockUpdate } from "./mock.ts";
import type { Bundle, DecodedPrice, Recomputed, Submission, Verification } from "./types.ts";

export const VERIFIER_VERSION = "core-proof-1";
const TIER: Readonly<Record<string, number>> = { A: 3, B: 2, C: 1 };
const voidIndex = (n: VoidReasonName) => VOID_REASONS.indexOf(n);

/** `raw` is the entry of updateData that carried the feed (archived in pyth_updates). */
export type FoundUpdate = {
  decoded: DecodedPrice;
  raw: Hex;
  accumulator?: {
    major: number;
    minor: number;
    vaa: Vaa;
    message: Uint8Array;
    proof: Uint8Array[];
  };
};

/** Pyth's unique-parse acceptance: publishTime in [lo, hi] and prevPublishTime < lo. */
const accepts = (d: DecodedPrice, w: { lo: number; hi: number }) =>
  d.publishTime >= w.lo && d.publishTime <= w.hi && d.prevPublishTime < w.lo;

/** The update in `updateData` that carries `pythId` (accumulator message or MockPyth layout). With `window`, the
 *  first one Pyth's parsePriceFeedUpdatesUnique would accept, as Pyth takes the first match inside the window;
 *  failing that (or without `window`), the first one for the feed, so the window checks can say why it fails. */
export function decodeUpdateFor(
  updateData: readonly Hex[],
  pythId: Hex,
  window?: { lo: number; hi: number },
): FoundUpdate | null {
  const id = pythId.toLowerCase();
  let first: FoundUpdate | null = null;
  const take = (f: FoundUpdate): boolean => {
    first ??= f;
    return window !== undefined && accepts(f.decoded, window);
  };
  for (const h of updateData) {
    if (isAccumulator(h)) {
      let parsed: ReturnType<typeof parseAccumulatorUpdate>;
      try {
        parsed = parseAccumulatorUpdate(h);
      } catch {
        continue;
      }
      for (const u of parsed.updates) {
        let m: ReturnType<typeof parsePriceMessage>;
        try {
          m = parsePriceMessage(u.message);
        } catch {
          continue;
        }
        if (m.feedId.toLowerCase() !== id) continue;
        const f: FoundUpdate = {
          decoded: {
            format: "accumulator",
            feedId: m.feedId,
            price: m.price.toString(),
            conf: m.conf.toString(),
            expo: m.expo,
            publishTime: m.publishTime,
            prevPublishTime: m.prevPublishTime,
          },
          raw: h,
          accumulator: {
            major: parsed.major,
            minor: parsed.minor,
            vaa: parsed.vaa,
            message: u.message,
            proof: u.proof,
          },
        };
        if (take(f)) return f;
      }
      continue;
    }
    const d = decodeMockUpdate(h);
    if (d && d.feedId.toLowerCase() === id && take({ decoded: d, raw: h }))
      return { decoded: d, raw: h };
  }
  return first;
}

export type SubmissionCheck = {
  level: 0 | 1 | 2 | 3;
  checks: Record<string, boolean>;
  notes: string[];
  decoded: DecodedPrice | null;
  update: { price: bigint; conf: bigint; expo: number } | null;
};

const all = (c: Record<string, boolean>, keys: string[]) => keys.every((k) => c[k] === true);

/** Wormhole Messages.verifySignatures: every signature must recover (v is 0 or 1 on the wire) to the guardian at its
 *  index, and indexes must be strictly ascending and inside the set. */
async function signaturesValid(
  vaa: Vaa,
  set: readonly string[],
): Promise<{ valid: number; allValid: boolean }> {
  const digest = vaaDigest(vaa.body);
  let last = -1;
  let valid = 0;
  let allValid = true;
  for (const s of vaa.signatures) {
    if (s.index <= last || s.index >= set.length || s.v > 1) {
      allValid = false;
      continue;
    }
    last = s.index;
    try {
      const who = await recoverAddress({
        hash: digest,
        signature: { r: s.r, s: s.s, yParity: s.v },
      });
      if (who.toLowerCase() === (set[s.index] as string).toLowerCase()) valid += 1;
      else allValid = false;
    } catch {
      allValid = false;
    }
  }
  return { valid, allValid };
}

/** Spec §6.7: level 0 (no bytes), 1 (decoded and matched), 2 (accumulator Merkle proof), 3 (guardian quorum).
 *  A superseded guardian set's expiry is not checked: the pinned sets are the ones Pyth accepted. */
export async function verifySubmission(
  sub: Submission,
  ctx: { side: Side; anchor: number; pythId: Hex; wad: bigint },
  sets: GuardianSets,
  p: string,
  trust: TrustAnchors = PYTH_TRUST,
): Promise<SubmissionCheck> {
  const checks: Record<string, boolean> = {};
  const notes: string[] = [];
  const level0 = (): SubmissionCheck => ({ level: 0, checks, notes, decoded: null, update: null });
  const tier = TIER[sub.tier];
  if (tier === undefined) {
    checks[`${p}.tierWindow`] = false;
    notes.push(`${p}: tier ${sub.tier} has no publish-time window`);
    return level0();
  }
  const win = tierWindow(ctx.side, ctx.anchor, tier);
  if (!sub.updateData || sub.source === "unavailable") {
    if (sub.publishTime !== null)
      checks[`${p}.eventWindow`] = sub.publishTime >= win.lo && sub.publishTime <= win.hi;
    notes.push(`${p}: update bytes unavailable${sub.reason ? ` (${sub.reason})` : ""}; unverified`);
    return level0();
  }
  const found = decodeUpdateFor(sub.updateData, ctx.pythId, win);
  checks[`${p}.feedId`] = found !== null;
  if (!found) {
    notes.push(`${p}: no update for the snapshotted feed`);
    return level0();
  }
  const d = found.decoded;
  const raw = { price: BigInt(d.price), conf: BigInt(d.conf), expo: d.expo };
  const { price8, conf8 } = to8(raw.price, raw.conf, raw.expo);
  checks[`${p}.price8`] = toTokenTerms(price8, ctx.wad) === BigInt(sub.price8);
  checks[`${p}.conf8`] = toTokenTermsConf(conf8, ctx.wad) === BigInt(sub.conf8);
  if (sub.publishTime !== null) checks[`${p}.publishTime`] = d.publishTime === sub.publishTime;
  checks[`${p}.tierWindow`] = d.publishTime >= win.lo && d.publishTime <= win.hi;
  checks[`${p}.uniqueParse`] = d.prevPublishTime < win.lo;
  if (!all(checks, Object.keys(checks)))
    return { level: 0, checks, notes, decoded: d, update: raw };
  if (!found.accumulator) {
    notes.push(`${p}: MockPyth update (no signature in this format)`);
    return { level: 1, checks, notes, decoded: d, update: raw };
  }
  const { major, vaa, message, proof } = found.accumulator;
  checks[`${p}.magic`] = major === ACCUMULATOR_MAJOR && vaa.version === VAA_VERSION;
  checks[`${p}.emitter`] = trust.sources.some(
    (s) =>
      s.chain === vaa.emitterChain && s.emitter.toLowerCase() === vaa.emitterAddress.toLowerCase(),
  );
  let root: Uint8Array | null = null;
  try {
    root = parsePayloadRoot(vaa.payload);
    checks[`${p}.payloadRoot`] = true;
  } catch {
    checks[`${p}.payloadRoot`] = false;
  }
  checks[`${p}.merkleProof`] = root !== null && rootMatches(leafHash(message), proof, root);
  const l2 = [`${p}.magic`, `${p}.emitter`, `${p}.payloadRoot`, `${p}.merkleProof`];
  if (!all(checks, l2)) return { level: 1, checks, notes, decoded: d, update: raw };
  const set = sets[vaa.guardianSetIndex];
  checks[`${p}.guardianSet`] = set !== undefined;
  if (!set) {
    notes.push(`${p}: unknown guardian set ${vaa.guardianSetIndex}; stops at level 2`);
    return { level: 2, checks, notes, decoded: d, update: raw };
  }
  const sig = await signaturesValid(vaa, set);
  const need = quorum(set.length, trust.quorum);
  checks[`${p}.signatures`] = sig.allValid && vaa.signatures.length > 0;
  checks[`${p}.quorum`] = sig.valid >= need && vaa.signatures.length >= need;
  if (!checks[`${p}.quorum`])
    notes.push(
      `${p}: ${sig.valid} valid of ${vaa.signatures.length} signatures, guardian set ${vaa.guardianSetIndex} (${set.length}) needs ${need} (${trust.quorum})`,
    );
  const ok3 = checks[`${p}.signatures`] && checks[`${p}.quorum`];
  return { level: ok3 ? 3 : 2, checks, notes, decoded: d, update: raw };
}

export type BundleCheck = Verification & { close: CloseResult; markets: Recomputed[] };

/** Verifies the decisive (last) submission of each side, recomputes the close and every market (spec D25). */
export async function verifyBundle(
  b: Bundle,
  opts: { sets?: GuardianSets; block?: number; trust?: TrustAnchors } = {},
): Promise<BundleCheck> {
  const sets = opts.sets ?? GUARDIAN_SETS;
  const trust = opts.trust ?? PYTH_TRUST;
  const wad = BigInt(b.multiplierSnapshot);
  const notes: string[] = [];
  const checks: Record<string, boolean> = {};
  const chainVoid = voidIndex(b.close.dayVoid);
  const decisive = b.close.submissions.at(-1);
  const cv = decisive
    ? await verifySubmission(
        decisive,
        { side: "close", anchor: b.closeTs, pythId: b.pythId, wad },
        sets,
        "close",
        trust,
      )
    : null;
  if (!decisive) notes.push("close: no submission (voidExpired)");
  Object.assign(checks, cv?.checks ?? {});
  notes.push(...(cv?.notes ?? []));
  const crossCheck =
    b.crossCheck.available && b.crossCheck.answer8 !== null
      ? { fresh: b.crossCheck.fresh, answer8: BigInt(b.crossCheck.answer8) }
      : null;
  const closeR: CloseResult = !decisive
    ? { price8: 0n, conf8: 0n, dayVoid: chainVoid }
    : cv?.update && cv.level >= 1
      ? closeFromUpdate({ update: cv.update, wad, crossCheck, chainDayVoid: chainVoid })
      : closeFromEvent(BigInt(decisive.price8), BigInt(decisive.conf8), chainVoid);
  checks["close.recompute"] =
    closeR.dayVoid === chainVoid &&
    (chainVoid === VoidReason.NO_PRICE ||
      (closeR.price8 === BigInt(b.close.price8) && closeR.conf8 === BigInt(b.close.conf8)));
  let openR: OpenResult | null = null;
  let ov: SubmissionCheck | null = null;
  if (b.open) {
    const od = b.open.submissions.at(-1);
    ov = od
      ? await verifySubmission(
          od,
          { side: "open", anchor: b.openTs, pythId: b.pythId, wad },
          sets,
          "open",
          trust,
        )
      : null;
    Object.assign(checks, ov?.checks ?? {});
    notes.push(...(ov?.notes ?? []));
    const fromUpdate =
      ov?.update && ov.level >= 1 ? to8(ov.update.price, ov.update.conf, ov.update.expo) : null;
    openR = {
      final: b.open.final,
      dayVoid: voidIndex(b.open.dayVoid),
      price8: fromUpdate ? toTokenTerms(fromUpdate.price8, wad) : BigInt(b.open.price8),
      conf8: fromUpdate ? toTokenTermsConf(fromUpdate.conf8, wad) : BigInt(b.open.conf8),
    };
  }
  const markets: Recomputed[] = b.markets.map((m) => {
    if (m.voidReason === "GUARDIAN")
      return {
        state: "VOIDED",
        winner: null,
        voidReason: "GUARDIAN",
        matches: m.state === "VOIDED",
      };
    const o = marketOutcome(
      m.kind as KindName,
      m.edges8.map((e) => BigInt(e)),
      closeR,
      m.kind === "UPDOWN" ? openR : null,
    );
    const matches =
      m.state === "TRADING"
        ? null
        : o.state === m.state && o.winner === m.winner && o.voidReason === m.voidReason;
    return { ...o, matches };
  });
  checks["markets.recompute"] = markets.every((m) => m.matches !== false);
  const levels = [
    decisive ? (cv?.level ?? 0) : 0,
    ...(b.open?.submissions.length ? [ov?.level ?? 0] : []),
  ];
  const recomputeOk = checks["close.recompute"] === true && checks["markets.recompute"] === true;
  return {
    level: Math.min(...levels) as 0 | 1 | 2 | 3,
    ok: Object.values(checks).every(Boolean),
    checks,
    notes,
    recomputeOk,
    verifier: VERIFIER_VERSION,
    verifiedAtBlock: opts.block ?? 0,
    close: closeR,
    markets,
  };
}
