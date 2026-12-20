// Offline proof verifier (spec §6.7): re-checks a settlement's decisive Pyth update and recomputes the day.
// Browser-safe: crypto comes from viem only.
import { type Hex, keccak256, recoverAddress, toHex } from "viem";
import { sessionFor } from "../calendar/nyse.ts";
import {
  KINDS,
  type KindName,
  STATES,
  TIERS,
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
  GUARDIAN_EXPIRY,
  GUARDIAN_SETS,
  type GuardianSets,
  PYTH_TRUST,
  quorum,
  type TrustAnchors,
} from "./guardians.ts";
import { decodeMockUpdate } from "./mock.ts";
import type {
  Bundle,
  DecodedPrice,
  Recomputed,
  SideResult,
  Submission,
  Verification,
} from "./types.ts";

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
 *
 *  Level 3 means: the signatures meet the quorum rule that the on-chain Pyth receiver enforces, against its pinned
 *  guardian set (the rule is measured per chain by scripts/guardian-sets.ts). It is the check the chain runs and
 *  nothing stronger. A set whose pinned expirationTime is non-zero and earlier than the message's publishTime had
 *  been superseded when the price was published, so the update stops at level 2.
 *
 *  `level` is the last level whose checks all passed; a failure above it does not lower it (an accumulator update
 *  whose Merkle proof fails still reports level 1). Consumers must read `ok` (or the checks), not only `level`. */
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
    // Nothing was verified: the check fails, so `ok` is false for a bundle whose bytes are unavailable.
    checks[`${p}.updateBytes`] = false;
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
  // Anchors without an expiry map use the pinned expiries; a set with no entry is unknown and fails.
  const expiry = (trust.expiry ?? GUARDIAN_EXPIRY)[vaa.guardianSetIndex];
  checks[`${p}.guardianSetExpiry`] =
    expiry !== undefined && (expiry === 0 || expiry >= d.publishTime);
  if (!checks[`${p}.guardianSetExpiry`]) {
    notes.push(
      expiry === undefined
        ? `${p}: no expiry pinned for guardian set ${vaa.guardianSetIndex}; stops at level 2`
        : `${p}: guardian set ${vaa.guardianSetIndex} expired at ${expiry}, before the publish time ${d.publishTime}; stops at level 2`,
    );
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

type VerifyOpts = { sets?: GuardianSets; block?: number; trust?: TrustAnchors };

const INT = /^-?\d+$/;
const UINT = /^\d+$/;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const HEX_BYTES = /^0x([0-9a-fA-F]{2})*$/;
const isIn = (list: readonly string[], v: unknown) => typeof v === "string" && list.includes(v);

/** What makes a bundle unreadable: a non-numeric integer string, an unknown enum name, malformed hex or a missing
 *  part. Empty means the verifier can run. */
export function bundleProblems(b: Bundle): string[] {
  const out: string[] = [];
  const num = (what: string, v: unknown, re = INT) => {
    if (typeof v !== "string" || !re.test(v))
      out.push(`${what}: ${JSON.stringify(v)} is not an integer`);
  };
  const side = (name: string, s: SideResult) => {
    if (!s || typeof s !== "object") return out.push(`${name}: missing`);
    // A side that never got a price (voidExpired, voidNoOpen) carries null prices: no submissions and tier NONE, or
    // a NO_PRICE / NO_OPEN void. Any other side must have them.
    const unpriced =
      s.price8 === null &&
      s.conf8 === null &&
      (s.dayVoid === "NO_PRICE" ||
        s.dayVoid === "NO_OPEN" ||
        (s.tier === "NONE" && Array.isArray(s.submissions) && s.submissions.length === 0));
    if (!unpriced) {
      num(`${name}.price8`, s.price8);
      num(`${name}.conf8`, s.conf8, UINT);
    }
    if (!isIn(TIERS, s.tier)) out.push(`${name}.tier: unknown ${JSON.stringify(s.tier)}`);
    if (!isIn(VOID_REASONS, s.dayVoid))
      out.push(`${name}.dayVoid: unknown ${JSON.stringify(s.dayVoid)}`);
    if (!Array.isArray(s.submissions)) return out.push(`${name}.submissions: missing`);
    s.submissions.forEach((x, i) => {
      const at = `${name}.submissions[${i}]`;
      if (!x || typeof x !== "object") {
        out.push(`${at}: missing`);
        return;
      }
      num(`${at}.price8`, x.price8);
      num(`${at}.conf8`, x.conf8, UINT);
      if (!isIn(TIERS, x.tier)) out.push(`${at}.tier: unknown ${JSON.stringify(x.tier)}`);
      if (x.publishTime !== null && !Number.isSafeInteger(x.publishTime))
        out.push(`${at}.publishTime: ${JSON.stringify(x.publishTime)}`);
      if (
        x.updateData !== null &&
        (!Array.isArray(x.updateData) ||
          !x.updateData.every((h) => typeof h === "string" && HEX_BYTES.test(h)))
      )
        out.push(`${at}.updateData: not hex bytes`);
    });
  };
  if (!b || typeof b !== "object") return ["bundle: not an object"];
  num("multiplierSnapshot", b.multiplierSnapshot, UINT);
  if (typeof b.pythId !== "string" || !HEX32.test(b.pythId))
    out.push("pythId: not 32 bytes of hex");
  if (typeof b.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.date))
    out.push(`date: ${JSON.stringify(b.date)}`);
  for (const k of ["dayId", "openTs", "closeTs"] as const)
    if (!Number.isSafeInteger(b[k])) out.push(`${k}: ${JSON.stringify(b[k])}`);
  side("close", b.close);
  if (b.open !== null) side("open", b.open);
  if (!b.crossCheck || typeof b.crossCheck !== "object") out.push("crossCheck: missing");
  else if (b.crossCheck.answer8 !== null) num("crossCheck.answer8", b.crossCheck.answer8);
  if (!Array.isArray(b.markets)) out.push("markets: missing");
  else
    b.markets.forEach((m, i) => {
      if (!m || typeof m !== "object") {
        out.push(`markets[${i}]: missing`);
        return;
      }
      if (!isIn(KINDS, m.kind)) out.push(`markets[${i}].kind: unknown ${JSON.stringify(m.kind)}`);
      if (!isIn(STATES, m.state))
        out.push(`markets[${i}].state: unknown ${JSON.stringify(m.state)}`);
      if (m.voidReason !== null && !isIn(VOID_REASONS, m.voidReason))
        out.push(`markets[${i}].voidReason: unknown ${JSON.stringify(m.voidReason)}`);
      if (!Array.isArray(m.edges8)) out.push(`markets[${i}].edges8: missing`);
      else
        m.edges8.forEach((e, j) => {
          num(`markets[${i}].edges8[${j}]`, e);
        });
    });
  return out;
}

/** A short fingerprint of everything a verdict depends on besides the bundle: the verifier version, the pinned
 *  guardian sets, expiries, data sources and quorum rule. A stored bundle whose fingerprint differs is re-verified. */
export function trustFingerprint(
  sets: GuardianSets = GUARDIAN_SETS,
  trust: TrustAnchors = PYTH_TRUST,
): string {
  const canon = JSON.stringify({
    v: VERIFIER_VERSION,
    sets: Object.keys(sets)
      .map(Number)
      .sort((a, b) => a - b)
      .map((k) => [k, (sets[k] ?? []).map((a) => a.toLowerCase())]),
    expiry: Object.entries(trust.expiry ?? {}).sort((a, b) => Number(a[0]) - Number(b[0])),
    sources: trust.sources.map((s) => [s.chain, s.emitter.toLowerCase()]),
    quorum: trust.quorum,
  });
  return keccak256(toHex(canon)).slice(2, 18);
}

/** The result for a bundle the verifier cannot read: level 0, not ok, with the reasons. Never a throw. */
function failed(reasons: string[], opts: VerifyOpts): BundleCheck {
  return {
    level: 0,
    ok: false,
    checks: { "bundle.wellFormed": false },
    notes: reasons.map((r) => `bundle: ${r}`),
    recomputeOk: null, // nothing was recomputed: not a mismatch
    verifier: VERIFIER_VERSION,
    verifiedAtBlock: opts.block ?? 0,
    close: { price8: 0n, conf8: 0n, dayVoid: VoidReason.NO_PRICE },
    markets: [],
  };
}

/** Verifies the decisive (last) submission of each side, recomputes the close and every market (spec D25).
 *  Never throws: a malformed bundle gives `ok: false` with the reasons in `notes`. The publish-time windows are
 *  anchored on the session the NYSE calendar gives for `date` (early closes included), not on the bundle's own
 *  `openTs`/`closeTs`; a disagreement fails `bundle.anchors`. Consumers must read `ok`, not only `level` (see
 *  verifySubmission). */
export async function verifyBundle(b: Bundle, opts: VerifyOpts = {}): Promise<BundleCheck> {
  try {
    const problems = bundleProblems(b);
    if (problems.length) return failed(problems, opts);
    return await verifyWellFormed(b, opts);
  } catch (e) {
    return failed([e instanceof Error ? e.message : String(e)], opts);
  }
}

async function verifyWellFormed(b: Bundle, opts: VerifyOpts): Promise<BundleCheck> {
  const sets = opts.sets ?? GUARDIAN_SETS;
  const trust = opts.trust ?? PYTH_TRUST;
  const wad = BigInt(b.multiplierSnapshot);
  const notes: string[] = [];
  const checks: Record<string, boolean> = {};
  let session: ReturnType<typeof sessionFor> = null;
  try {
    session = sessionFor(b.date);
  } catch (e) {
    notes.push(`bundle: ${e instanceof Error ? e.message : String(e)}`);
  }
  checks["bundle.anchors"] =
    session !== null &&
    session.dayId === b.dayId &&
    session.openTs === b.openTs &&
    session.closeTs === b.closeTs;
  if (!session)
    notes.push(`bundle: ${b.date} is not a trading session; windows use the bundle's times`);
  else if (!checks["bundle.anchors"])
    notes.push(
      `bundle: day ${b.dayId}, open ${b.openTs} and close ${b.closeTs} differ from the calendar's ${session.dayId}, ${session.openTs} and ${session.closeTs}`,
    );
  const closeTs = session?.closeTs ?? b.closeTs;
  const openTs = session?.openTs ?? b.openTs;
  const chainVoid = voidIndex(b.close.dayVoid);
  const decisive = b.close.submissions.at(-1);
  const cv = decisive
    ? await verifySubmission(
        decisive,
        { side: "close", anchor: closeTs, pythId: b.pythId, wad },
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
      (closeR.price8 === BigInt(b.close.price8 ?? 0) &&
        closeR.conf8 === BigInt(b.close.conf8 ?? 0)));
  let openR: OpenResult | null = null;
  let ov: SubmissionCheck | null = null;
  if (b.open) {
    const od = b.open.submissions.at(-1);
    ov = od
      ? await verifySubmission(
          od,
          { side: "open", anchor: openTs, pythId: b.pythId, wad },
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
      // A null price (NO_PRICE) is void whatever its value; marketOutcome never reads it.
      price8: fromUpdate ? toTokenTerms(fromUpdate.price8, wad) : BigInt(b.open.price8 ?? 0),
      conf8: fromUpdate ? toTokenTermsConf(fromUpdate.conf8, wad) : BigInt(b.open.conf8 ?? 0),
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
