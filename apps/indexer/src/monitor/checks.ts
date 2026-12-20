import type { Address } from "viem";
import type { Finding } from "../context.ts";

export const HEAD_GAP_BLOCKS = 20n;
export const SECONDARY_DOWN_KEY = "secondaryRpcDown";
export const LAG_HOLD_MS = 120_000;

export function headGap(primary: bigint, secondary: bigint | null): Finding | null {
  if (secondary === null) return null;
  const gap = primary > secondary ? primary - secondary : secondary - primary;
  return gap > HEAD_GAP_BLOCKS
    ? {
        code: "headGap",
        key: "headGap",
        severity: "warn",
        msg: "the two RPC heads are more than 20 blocks apart",
        detail: { primary, secondary },
      }
    : null;
}

export function secondaryDown(down: boolean): Finding | null {
  return down
    ? {
        code: SECONDARY_DOWN_KEY,
        key: SECONDARY_DOWN_KEY,
        severity: "warn",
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
          severity: "warn",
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
        severity: "warn",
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
        severity: "critical",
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
      severity: "critical",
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
};

export function poolSolvency(p: PoolLive): Finding[] {
  const out: Finding[] = [];
  if (p.usdgBalance < p.freeCash + p.owedTotal)
    out.push({
      code: "poolSolvency",
      key: "poolSolvency:usdg",
      severity: "critical",
      msg: "pool USDG balance below free cash plus owed payouts",
      detail: { ...p },
    });
  if (p.lpHeld < p.queuedShares)
    out.push({
      code: "poolSolvency",
      key: "poolSolvency:lp",
      severity: "critical",
      msg: "pool holds fewer LP shares than are queued",
      detail: { lpHeld: p.lpHeld, queuedShares: p.queuedShares },
    });
  return out;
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
        severity: "warn",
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
      severity: "critical",
      msg: "I1: market cash below its liability",
      detail: { market: m.address, cash: m.cash, liability: m.liability },
    });
  const covered = m.state === 0 ? m.balance : m.balance + m.paidOut + m.returned;
  if (covered < m.cash + m.feeEscrow)
    out.push({
      code: "i2",
      key: `i2:${m.address}`,
      severity: "critical",
      msg: "I2: market USDG balance does not cover cash and fees",
      detail: { market: m.address, balance: m.balance, cash: m.cash, feeEscrow: m.feeEscrow },
    });
  return out;
}

export function lateSettlement(
  days: { token: Address; dayId: number; closeTs: number; final: boolean }[],
  now: number,
): Finding[] {
  return days
    .filter((d) => !d.final && now > d.closeTs + 1_800)
    .map((d) => ({
      code: "lateSettlement",
      key: `lateSettlement:${d.token}:${d.dayId}`,
      severity: "warn" as const,
      msg: "no final close 30 minutes after the bell",
      detail: { token: d.token, dayId: d.dayId },
    }));
}

/** One stored bundle. `ok` is the verifier's verdict (false whenever the bytes are unavailable, or an accumulator
 *  check fails: the level alone is not a verdict). `recomputeOk` is null for an incomplete bundle: nothing was
 *  recomputed, so it is never a mismatch, only an unverifiable proof. */
export type BundleRow = {
  token: Address;
  dayId: number;
  level: number;
  ok: boolean;
  recomputeOk: boolean | null;
  unavailable: boolean;
};

export function bundleFindings(rows: BundleRow[]): Finding[] {
  const out: Finding[] = [];
  for (const r of rows) {
    if (r.recomputeOk === false)
      out.push({
        code: "recomputeMismatch",
        key: `recompute:${r.token}:${r.dayId}`,
        severity: "critical",
        msg: "a final close or market outcome differs from the reference recompute",
        detail: { token: r.token, dayId: r.dayId },
      });
    if (!r.ok || r.recomputeOk === null || r.unavailable)
      out.push({
        code: "proofUnverifiable",
        key: `proofUnverifiable:${r.token}:${r.dayId}`,
        severity: "warn",
        msg: "the settlement proof of a day cannot be verified",
        detail: { token: r.token, dayId: r.dayId, level: r.level },
      });
  }
  return out;
}
