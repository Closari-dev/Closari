import type { ExecResult } from "./executor.ts";
import { type Action, actionKey, claimKey } from "./planner.ts";

/** The pool state a backoff was taken against (processQueue no-op only). */
export type QueuePool = { freeCash: bigint; queueHead: bigint };

export type Backoff = { until: number; attempts: number; pool?: QueuePool };

/** Payouts whose action key is the payee (spec §5.7: backoff per receiver or account). processQueue and claimMany
 *  pay many payees: their deferrals never back off the action key (receivers retry via claimWithdrawal, accounts via
 *  claimBackoffs). */
const PAYOUTS = new Set<Action["kind"]>(["claimWithdrawal", "claimBounty", "claimTreasury"]);

/** A payout refused again: 10 min, doubling to 24 h. */
const PAYOUT_BASE = 600;
const PAYOUT_CAP = 86_400;

/** No settleClose waits longer than this, whatever failed: a day still unsettled when its settle window closes voids,
 *  price or not. */
export const SETTLE_RETRY_CAP = 120;

/** actionKey of processQueue. */
const QUEUE_KEY = actionKey({ kind: "processQueue", maxItems: 0, due: 0 });

const grow = (base: number, cap: number, prev: Backoff | undefined, now: number): Backoff => {
  const attempts = (prev?.attempts ?? 0) + 1;
  return { until: now + Math.min(cap, base * 2 ** (attempts - 1)), attempts };
};

/** M4 spec §5.5, §5.7 and §6.1. Null clears the key's backoff. A sent claimMany or processQueue never backs off its
 *  key on deferral; failures (retry, alert, reverted) still do. A sent processQueue that processed no request (the
 *  head request needs more than the pool's free cash: HousePool stops without reverting) waits 10 min, doubling to
 *  24 h, instead of sending the same no-op every tick. It records `pool` (the snapshot's free cash and queue head) so
 *  pruneQueueBackoff can end the wait as soon as the queue might move.
 *  A settleClose (also one skipped for want of a round) waits at most SETTLE_RETRY_CAP, and at most half of what is
 *  left of its settle window, whose last second is `settleEnd`: a wait never uses the window up, and tries get closer
 *  together towards its end. `now` is the block time the tick started at, so a try that took minutes (no receipt) has
 *  already served its wait. */
export function nextBackoff(
  a: Action,
  r: ExecResult,
  prev: Backoff | undefined,
  now: number,
  pool?: QueuePool,
  settleEnd?: number,
): Backoff | null {
  if (r.status === "sent") {
    if (a.kind === "processQueue") {
      if (r.processed !== 0) return null;
      const b = grow(PAYOUT_BASE, PAYOUT_CAP, prev, now);
      return pool ? { ...b, pool: { freeCash: pool.freeCash, queueHead: pool.queueHead } } : b;
    }
    return r.deferred && PAYOUTS.has(a.kind) ? grow(PAYOUT_BASE, PAYOUT_CAP, prev, now) : null;
  }
  if (r.status === "skipped" && !r.noRound) return null;
  const b =
    r.status === "alert" || r.status === "reverted"
      ? grow(60, 1_800, prev, now)
      : grow(30, 600, prev, now);
  if (a.kind !== "settleClose") return b;
  const half = settleEnd === undefined ? SETTLE_RETRY_CAP : Math.floor((settleEnd - now) / 2);
  return { ...b, until: Math.min(b.until, now + Math.min(SETTLE_RETRY_CAP, Math.max(0, half))) };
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

/** M4 spec §5.5. Drops the processQueue no-op backoff once the pool's free cash rose (a sweep or a deposit) or its
 *  queue head moved since the no-op: the head request may fit now, so the queue (and the listing that waits for it)
 *  is not held for the rest of a wait of up to 24 h. A failed send carries no pool state and simply expires. */
export function pruneQueueBackoff(backoff: Map<string, Backoff>, pool: QueuePool): void {
  const b = backoff.get(QUEUE_KEY);
  if (!b?.pool) return;
  if (pool.freeCash > b.pool.freeCash || pool.queueHead !== b.pool.queueHead)
    backoff.delete(QUEUE_KEY);
}
