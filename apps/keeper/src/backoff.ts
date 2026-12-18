import type { ExecResult } from "./executor.ts";
import { type Action, claimKey } from "./planner.ts";

export type Backoff = { until: number; attempts: number };

/** Payouts whose action key is the payee (spec §5.7: backoff per receiver or account). processQueue and claimMany
 *  pay many payees: their deferrals never back off the action key (receivers retry via claimWithdrawal, accounts via
 *  claimBackoffs). */
const PAYOUTS = new Set<Action["kind"]>(["claimWithdrawal", "claimBounty", "claimTreasury"]);

/** A payout refused again: 10 min, doubling to 24 h. */
const PAYOUT_BASE = 600;
const PAYOUT_CAP = 86_400;

const grow = (base: number, cap: number, prev: Backoff | undefined, now: number): Backoff => {
  const attempts = (prev?.attempts ?? 0) + 1;
  return { until: now + Math.min(cap, base * 2 ** (attempts - 1)), attempts };
};

/** M4 spec §5.5, §5.7 and §6.1. Null clears the key's backoff. A sent claimMany or processQueue never backs off its
 *  key on deferral; failures (retry, alert, reverted) still do. A sent processQueue that processed no request (the
 *  head request needs more than the pool's free cash: HousePool stops without reverting) waits 10 min, doubling to
 *  24 h, instead of sending the same no-op every tick. */
export function nextBackoff(
  a: Action,
  r: ExecResult,
  prev: Backoff | undefined,
  now: number,
): Backoff | null {
  if (r.status === "sent") {
    if (a.kind === "processQueue")
      return r.processed === 0 ? grow(PAYOUT_BASE, PAYOUT_CAP, prev, now) : null;
    return r.deferred && PAYOUTS.has(a.kind) ? grow(PAYOUT_BASE, PAYOUT_CAP, prev, now) : null;
  }
  if (r.status === "skipped") {
    const improving = (a.kind === "recordOpen" || a.kind === "submitClose") && a.minTier > 1;
    return r.noPrice && improving ? grow(30, 30, prev, now) : null;
  }
  if (r.status === "retry") return grow(30, 600, prev, now);
  return grow(60, 1_800, prev, now);
}

/** Per-account backoffs after a sent claimMany (spec §5.7: payout backoff is per receiver or account). Each account
 *  whose ClaimDeferred is in the receipt waits 10 min, doubling to 24 h; every other account of the chunk was paid and
 *  is cleared (null). Keys are claimKey(market, account). Empty unless the action is a sent claimMany. */
export function claimBackoffs(
  a: Action,
  r: ExecResult,
  prev: ReadonlyMap<string, Backoff>,
  now: number,
): Map<string, Backoff | null> {
  const out = new Map<string, Backoff | null>();
  if (a.kind !== "claimMany" || r.status !== "sent") return out;
  const deferred = new Set((r.deferredAccounts ?? []).map((x) => x.toLowerCase()));
  for (const account of a.accounts) {
    const key = claimKey(a.market, account);
    out.set(
      key,
      deferred.has(account.toLowerCase())
        ? grow(PAYOUT_BASE, PAYOUT_CAP, prev.get(key), now)
        : null,
    );
  }
  return out;
}
