import { calendar } from "@closari/core";
import type { BothHeads } from "@closari/service";
import { type Address, formatUnits } from "viem";
import type { Finding } from "../context.ts";

/** Seconds, for a block takes 0.2 s on Base and 0.1 s or 12 elsewhere. */
export const HEAD_GAP_S = 15;
export const LAG_HOLD_MS = 120_000;

export function headGap(h: BothHeads): Finding | null {
  return h.apart !== undefined && h.apart !== null && h.apart > HEAD_GAP_S
    ? {
        code: "headGap",
        key: "headGap",
        msg: `the newest blocks of the two RPCs are more than ${HEAD_GAP_S} seconds apart`,
        detail: { seconds: h.apart, primary: h.primary, secondary: h.secondary },
      }
    : null;
}

export function secondaryDown(down: boolean): Finding | null {
  return down
    ? {
        code: "secondaryRpcDown",
        key: "secondaryRpcDown",
        msg: "the second RPC did not answer: the head gap cannot be measured",
      }
    : null;
}

/** Target (head - CONFIRMATIONS) more than LAG_ALERT_BLOCKS behind the head for 2 minutes. */
export class LagTracker {
  private since: number | null = null;
  check(cursor: bigint, head: bigint, nowMs: number, limit: number): Finding | null {
    if (head - cursor <= BigInt(limit)) {
      this.since = null;
      return null;
    }
    this.since ??= nowMs;
    return nowMs - this.since >= LAG_HOLD_MS
      ? {
          code: "indexerLag",
          key: "indexerLag",
          msg: "the indexer is behind the head",
          detail: { cursor, head },
        }
      : null;
  }
}

export type DayVoids = { dayId: number; finals: number; voided: number };
const last = <T extends { dayId: number }>(xs: T[], n: number) =>
  [...xs].sort((a, b) => a.dayId - b.dayId).slice(-n);
const over10 = (voided: number, finals: number) => finals > 0 && voided * 10 > finals;

/** Controller rule (D26): voided token-days above 10% of final token-days over the last 7 trading days. */
export function dayVoidRolling(days: DayVoids[]): Finding | null {
  const w = last(days, 7);
  const v = w.reduce((s, d) => s + d.voided, 0);
  const f = w.reduce((s, d) => s + d.finals, 0);
  return over10(v, f)
    ? {
        code: "dayVoids7d",
        key: "dayVoids7d",
        msg: "day-void rate above 10% over the last 7 trading days",
        detail: { voided: v, finals: f },
      }
    : null;
}

/** Backend §12 safety stop: above 10% on each of the last 3 trading days. */
export function dayVoidStop(days: DayVoids[]): Finding | null {
  const w = last(days, 3);
  return w.length === 3 && w.every((d) => over10(d.voided, d.finals))
    ? {
        code: "dayVoidStop",
        key: "dayVoidStop",
        msg: "safety stop: day voids above 10% on 3 consecutive trading days",
        detail: { days: w.map((d) => d.dayId) },
      }
    : null;
}

export type VoidLoss = { dayId: number; budget: bigint; returned: bigint };

/** Backend §12 (T13): pool loss on voided markets above 25% of their budgets over the last 5 trading days
 *  (rolling, like dayVoidStop, so the stop clears once the window moves on). */
export function voidLossStop(days: VoidLoss[]): Finding | null {
  const d = [...days].sort((a, b) => a.dayId - b.dayId);
  const w = d.slice(-5);
  const budget = w.reduce((s, x) => s + x.budget, 0n);
  const loss = w.reduce((s, x) => s + (x.budget - x.returned), 0n);
  if (budget > 0n && loss * 100n > budget * 25n)
    return {
      code: "voidLossStop",
      key: "voidLossStop",
      msg: "safety stop: void losses above 25% of their budgets over 5 trading days",
      detail: { from: w[0]?.dayId, budget, loss },
    };
  return null;
}

export type PoolLive = {
  usdgBalance: bigint;
  freeCash: bigint;
  owedTotal: bigint;
  lpHeld: bigint;
  queuedShares: bigint;
  reserved: bigint;
  navInstant: bigint;
  /** The most that all markets together may reserve; absent in stubs. */
  maxReservedBps?: number;
};

export function poolSolvency(p: PoolLive): Finding[] {
  const out: Finding[] = [];
  if (p.usdgBalance < p.freeCash + p.owedTotal)
    out.push({
      code: "poolSolvency",
      key: "poolSolvency:usdg",
      msg: "pool USDC balance below free cash plus owed payouts",
      detail: { ...p },
    });
  if (p.lpHeld < p.queuedShares)
    out.push({
      code: "poolSolvency",
      key: "poolSolvency:lp",
      msg: "pool holds fewer LP shares than are queued",
      detail: { lpHeld: p.lpHeld, queuedShares: p.queuedShares },
    });
  return out;
}

/** Less than this is dust: anybody can send some, and nobody will book it. */
export const UNBOOKED_MIN = 1_000_000n;
/** USDC that came by a plain transfer does not count until the depositor books it (bookTransfer). */
export function poolUnbooked(
  p: Pick<PoolLive, "usdgBalance" | "freeCash" | "owedTotal">,
): Finding | null {
  const amount = p.usdgBalance - p.freeCash - p.owedTotal;
  return amount >= UNBOOKED_MIN
    ? {
        code: "poolUnbooked",
        key: "poolUnbooked",
        msg: "the pool holds USDC that its books do not count yet",
        detail: { amount },
      }
    : null;
}

export function poolReserve(
  p: Pick<PoolLive, "reserved" | "navInstant">,
  bps: number,
): Finding | null {
  // A zero NAV with capital reserved is the worst case, not an exemption.
  return p.reserved > 0n && p.reserved * 10_000n > p.navInstant * BigInt(bps)
    ? {
        code: "poolReserve",
        key: "poolReserve",
        msg: "reserved capital above the alert share of the instant NAV",
        detail: { reserved: p.reserved, navInstant: p.navInstant, bps },
      }
    : null;
}

export type MarketLive = {
  address: Address;
  state: number;
  cash: bigint;
  liability: bigint;
  feeEscrow: bigint;
  paidOut: bigint;
  balance: bigint;
  returned: bigint;
};

/** I1′ (trading: cash ≥ liability) and I2 (trading: balance ≥ cash + feeEscrow; final, the M3 form:
 *  balance + paidOut + surplus swept ≥ cash + feeEscrow). The codes are `i1` and `i2` (the API counts them). */
export function marketInvariants(m: MarketLive): Finding[] {
  const out: Finding[] = [];
  if (m.state === 0 && m.cash < m.liability)
    out.push({
      code: "i1",
      key: `i1:${m.address}`,
      msg: "I1: market cash below its liability",
      detail: { market: m.address, cash: m.cash, liability: m.liability },
    });
  const covered = m.state === 0 ? m.balance : m.balance + m.paidOut + m.returned;
  if (covered < m.cash + m.feeEscrow)
    out.push({
      code: "i2",
      key: `i2:${m.address}`,
      msg: "I2: market USDC balance does not cover cash and fees",
      detail: { market: m.address, balance: m.balance, cash: m.cash, feeEscrow: m.feeEscrow },
    });
  return out;
}

/** Anybody can settle from 5 minutes after the bell on, and a multiplier or a pause that changes while nobody does can turn a price
 *  into a void. The keeper needs a minute, so after 10 minutes something is wrong. */
export const LATE_SETTLEMENT_S = 600;

export function lateSettlement(
  days: { token: Address; dayId: number; closeTs: number; final: boolean }[],
  now: number,
): Finding[] {
  return days
    .filter((d) => !d.final && now > d.closeTs + LATE_SETTLEMENT_S)
    .map((d) => ({
      code: "lateSettlement",
      key: `lateSettlement:${d.token}:${d.dayId}`,
      msg: "no final close 10 minutes after the bell",
      detail: { token: d.token, dayId: d.dayId },
    }));
}

/** A change of the deposit cap stays open as an alert for a day. */
export const CAP_NEWS_S = 86_400;

/** Who may put money into the pool, and up to what, has changed. A closing is most often the guardian's (closeDeposits), who
 *  needs no notice, so nobody has heard of it before; every other change was a proposal in the timelock. */
export function depositCapChanges(
  changes: { cap: bigint; tx: string; ts: number }[],
  now: number,
): Finding[] {
  return changes
    .filter((c) => now <= c.ts + CAP_NEWS_S)
    .map((c): Finding => {
      const detail = { cap: c.cap, tx: c.tx };
      return c.cap === 0n
        ? {
            code: "depositsClosed",
            key: `depositsClosed:${c.tx}`,
            msg: "Deposits into the pool were closed to everybody but the treasury, by the guardian or by a timelock proposal. Withdrawals go on.",
            detail,
            once: true,
          }
        : {
            code: "depositCapSet",
            key: `depositCapSet:${c.tx}`,
            msg: `Deposits into the pool are open to everybody, while the pool is worth up to ${formatUnits(c.cap, 6)} USDC with them.`,
            detail,
            once: true,
          };
    });
}

/** A guardian void stays open as an alert for a day. */
export const GUARDIAN_VOID_S = 86_400;

/** Every void by the guardian, also a planned one: the two signers' accounts could be somebody else's by now. */
export function guardianVoids(
  voids: { market: string; reasonHash: string; tx: string; ts: number }[],
  now: number,
): Finding[] {
  return voids
    .filter((v) => now <= v.ts + GUARDIAN_VOID_S)
    .map((v) => ({
      code: "guardianVoid",
      key: `guardianVoid:${v.market}`,
      msg: `The guardian voided market ${v.market}. Hash of the reason: ${v.reasonHash}`,
      detail: { market: v.market, reasonHash: v.reasonHash, tx: v.tx },
      once: true,
    }));
}

/** One stored bundle. `ok` is the verifier's verdict; `recomputeOk` is null for an incomplete bundle (nothing was
 *  recomputed, so it is never a mismatch). `expired`: the day ended with voidExpired, so it has no round and level 1
 *  is its ceiling. */
export type BundleRow = {
  token: Address;
  dayId: number;
  level: number;
  ok: boolean;
  recomputeOk: boolean | null;
  expired: boolean;
  /** The level stopped at 2 under an archive reader only on same-block notes (proof.sameBlockShortfall): "token" when
   *  the level-3 token check is among the unset ones (the corporate-action and pause voids were not confirmed at the
   *  settlement block), "latest" when only the feed's latest round is; null otherwise. */
  sameBlock: "latest" | "token" | null;
};

/** C22: every final day is recomputed at level 2, at level 3 when the primary RPC serves historical state. Three
 *  separate alerts: a recompute that differs from the chain (critical, the Backend §12 safety stop); a rule check that
 *  failed or a bundle that could not be built (`proofUnverifiable`, warn); and a bundle whose checks all passed but
 *  stopped below the expected level (`proofLevelShortfall`, warn), which is what an RPC read failure gives (the
 *  verifier leaves those checks unset). A shortfall never raises the critical alert. A day that stopped at level 2 only
 *  because the settlement block itself changed the feed or the token state is final at that level with a note: it is
 *  not a shortfall but an alert of its own: `proofLevelSameBlock` (info) for the feed's latest round,
 *  `proofLevelSameBlockToken` (warn) for the token state, since then the void at the bell was not confirmed at
 *  level 3. */
export function bundleFindings(rows: BundleRow[], minLevel: 2 | 3): Finding[] {
  const out: Finding[] = [];
  for (const r of rows) {
    if (r.recomputeOk === false)
      out.push({
        code: "recomputeMismatch",
        key: `recompute:${r.token}:${r.dayId}`,
        msg: "a final close or market outcome differs from the reference recompute",
        detail: { token: r.token, dayId: r.dayId },
      });
    if (!r.ok || r.recomputeOk === null)
      out.push({
        code: "proofUnverifiable",
        key: `proofUnverifiable:${r.token}:${r.dayId}`,
        msg: "the settlement record of a day failed a check or could not be built",
        detail: { token: r.token, dayId: r.dayId, level: r.level },
      });
    else if (!r.expired && r.level < minLevel && r.sameBlock !== null) {
      const detail = { token: r.token, dayId: r.dayId, level: r.level, unset: r.sameBlock };
      out.push(
        r.sameBlock === "token"
          ? {
              code: "proofLevelSameBlockToken",
              key: `proofLevelSameBlockToken:${r.token}:${r.dayId}`,
              msg: "the settlement block itself changed the token's corporate-action or pause state: the record is final at level 2 with a note, and the void at the bell is not confirmed at level 3",
              detail,
            }
          : {
              code: "proofLevelSameBlock",
              key: `proofLevelSameBlock:${r.token}:${r.dayId}`,
              msg: "the settlement block itself changed the feed's latest round: the record is final at level 2 with a note",
              detail,
            },
      );
    } else if (!r.expired && r.level < minLevel)
      out.push({
        code: "proofLevelShortfall",
        key: `proofLevel:${r.token}:${r.dayId}`,
        msg: "a day's settlement passed every check run but was not verified to the level the indexer's RPC should reach (a read failed)",
        detail: { token: r.token, dayId: r.dayId, level: r.level, minLevel },
      });
  }
  return out;
}

/** Spec §11.6. */
export const FEED_STALE_S = 72_000;
export const PHASE_ALERT_S = 86_400;
/** The median step sits just above the deviation threshold by construction (50 to 54 bps on 50 bps feeds, spec §2):
 *  the alert fires when it is more than 25% above the band, which a doubled threshold (100 bps) always passes. */
export const STEP_TOLERANCE_PCT = 125;

export type FeedRow = { token: Address; ticker: string; feed: Address; tieBandBps: number };
export type FeedState = FeedRow & {
  /** latestRoundData reverted through the proxy (an access controller, a broken aggregator): nothing else can be
   *  judged from it, and the oracle could not settle from it either. */
  unreadable: boolean;
  /** The latest round's updatedAt; null when the proxy did not answer. */
  updatedAt: number | null;
  phase: number | null;
  /** Null when the proxy has no such function or reverts. */
  accessController: Address | null;
  /** The last measured step; null while none has been measured (after a restart, during a catch-up). */
  medianStepBps: number | null;
  /** The phase as last stored; changedAt 0 is the value seen on the earliest read (no change yet). Null when the proxy
   *  did not answer. */
  lastPhase: { phase: number; changedAt: number } | null;
  /** When the asset's latest settlement landed, if its evidence shows an aggregator switch since the previous
   *  settled day or between its close round and its settlement (spec §16): seen from the chain records, so a switch
   *  inside a settle window alerts even when the live poll missed it (monitor down, state reset). */
  settledPhaseChangeAt: number | null;
};

/** The feed alerts; each key is `<code>:<feed>`. */
export const FEED_ALERTS = [
  "feedUnreadable",
  "feedStale",
  "feedAccessController",
  "feedPhaseChange",
  "feedStepAboveBand",
] as const;

/** The alert keys these reads say nothing about: the proxy reverted, or no step has been measured yet. An open alert
 *  under one of them stays open until it is measured. Outside the session a round's age does not matter, read or not. */
export function feedUnmeasured(rows: FeedState[], inSession: boolean): string[] {
  const out: string[] = [];
  for (const r of rows) {
    if (inSession && r.updatedAt === null) out.push(`feedStale:${r.feed}`);
    if (r.accessController === null) out.push(`feedAccessController:${r.feed}`);
    if (r.lastPhase === null) out.push(`feedPhaseChange:${r.feed}`);
    if (r.medianStepBps === null) out.push(`feedStepAboveBand:${r.feed}`);
  }
  return out;
}

export function stepFinding(r: FeedRow, medianStepBps: number): Finding | null {
  return medianStepBps * 100 > r.tieBandBps * STEP_TOLERANCE_PCT
    ? {
        code: "feedStepAboveBand",
        key: `feedStepAboveBand:${r.feed}`,
        msg: "a feed's median step over the last 5 trading days is above its tie band",
        detail: {
          token: r.token,
          ticker: r.ticker,
          feed: r.feed,
          medianStepBps,
          tieBandBps: r.tieBandBps,
        },
      }
    : null;
}

export function feedFindings(rows: FeedState[], now: number, inSession: boolean): Finding[] {
  const out: Finding[] = [];
  for (const r of rows) {
    const detail = { token: r.token, ticker: r.ticker, feed: r.feed };
    if (r.unreadable)
      out.push({
        code: "feedUnreadable",
        key: `feedUnreadable:${r.feed}`,
        msg: "a listed asset's Chainlink proxy reverts on latestRoundData",
        detail,
      });
    if (inSession && r.updatedAt !== null && now - r.updatedAt > FEED_STALE_S)
      out.push({
        code: "feedStale",
        key: `feedStale:${r.feed}`,
        msg: "a listed asset's Chainlink feed has not written a round for 20 hours",
        detail: { ...detail, updatedAt: r.updatedAt },
      });
    if (r.accessController !== null && BigInt(r.accessController) !== 0n)
      out.push({
        code: "feedAccessController",
        key: `feedAccessController:${r.feed}`,
        msg: "a Chainlink proxy has an access controller: the oracle may no longer read it",
        detail: { ...detail, accessController: r.accessController },
      });
    const live =
      r.lastPhase !== null &&
      r.lastPhase.changedAt > 0 &&
      now - r.lastPhase.changedAt < PHASE_ALERT_S;
    const settled = r.settledPhaseChangeAt !== null && now - r.settledPhaseChangeAt < PHASE_ALERT_S;
    if (live || settled)
      out.push({
        code: "feedPhaseChange",
        key: `feedPhaseChange:${r.feed}`,
        msg: "a Chainlink proxy moved to a new aggregator phase: check its earliest rounds",
        detail: {
          ...detail,
          phase: r.lastPhase?.phase ?? r.phase,
          seen: live ? "proxy" : "settlement",
          ...(settled ? { settledAt: r.settledPhaseChangeAt } : {}),
        },
      });
    const step = r.medianStepBps === null ? null : stepFinding(r, r.medianStepBps);
    if (step) out.push(step);
  }
  return out;
}

/** The median of |aᵢ − aᵢ₋₁| / aᵢ₋₁ in bps, each step floored to 0.01 bp; null with fewer than two answers. */
export function medianStepBps(answers: readonly bigint[]): number | null {
  const steps: number[] = [];
  for (let i = 1; i < answers.length; i++) {
    const prev = answers[i - 1] as bigint;
    const cur = answers[i] as bigint;
    if (prev <= 0n) continue;
    const d = cur > prev ? cur - prev : prev - cur;
    steps.push(Number((d * 1_000_000n) / prev) / 100);
  }
  if (!steps.length) return null;
  steps.sort((a, b) => a - b);
  const m = steps.length >> 1;
  return steps.length % 2
    ? (steps[m] as number)
    : ((steps[m - 1] as number) + (steps[m] as number)) / 2;
}

/** Inside a session's [open, close] (the NYSE calendar; a regular session is the same UTC date as its ET date). */
export function inTradingWindow(now: number): boolean {
  try {
    const s = calendar.sessionFor(new Date(now * 1_000).toISOString().slice(0, 10));
    return s !== null && now >= s.openTs && now <= s.closeTs;
  } catch {
    return false;
  }
}

/** The open of the earliest of the last 5 sessions that opened at or before `now` (7 days back when the calendar
 *  cannot say). */
export function stepWindowStart(now: number): number {
  let start = now - 7 * 86_400;
  let found = 0;
  for (let d = Math.floor(now / 86_400), i = 0; i < 15 && found < 5; i++, d--) {
    try {
      const s = calendar.sessionFor(calendar.isoOf(d));
      if (s && s.openTs <= now) {
        found += 1;
        start = s.openTs;
      }
    } catch {
      break;
    }
  }
  return start;
}

/** One settled day of an asset, read through its current feed. */
export type SettledRound = { roundId: bigint; latestRoundId: bigint; settledAt: number };

/** Spec §16: an aggregator switch inside a settle window shows in the settlement records. Given the asset's latest
 *  settled days (newest to oldest), the time the newest one settled when its close round and the latest round at its
 *  settlement are in different phases, or when the phase at its settlement differs from the phase at the previous
 *  settlement (the switch happened in between, possibly inside the previous day's settle window). Else null. */
export function settledPhaseChangeAt(rows: readonly SettledRound[]): number | null {
  const [last, prev] = rows;
  if (!last) return null;
  const phase = (id: bigint) => id >> 64n;
  if (phase(last.roundId) !== phase(last.latestRoundId)) return last.settledAt;
  if (prev && phase(prev.latestRoundId) !== phase(last.latestRoundId)) return last.settledAt;
  return null;
}
