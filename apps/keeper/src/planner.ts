import { calendar, settlement } from "@closari/core";
import type { Address } from "viem";
import type { KeeperConfig } from "./config.ts";
import type { Candidate, DaySnap, Snapshot } from "./snapshot.ts";
import { isEarlyClose, State, utcDay } from "./time.ts";

const { SETTLE_DELAY, SETTLE_WINDOW } = settlement;

export type Action =
  | { kind: "settleClose" | "voidExpired"; token: Address; dayId: number; due: number }
  | { kind: "settle"; token: Address; dayId: number; count: number; due: number }
  | { kind: "distribute"; market: Address; due: number }
  | { kind: "sweep"; market: Address; traded: boolean; due: number }
  | { kind: "processQueue"; maxItems: number; due: number }
  | {
      kind: "listDay";
      token: Address;
      dayId: number;
      forced: boolean;
      pending: string[];
      due: number;
    }
  | { kind: "claimBounty"; due: number }
  | { kind: "claimTreasury"; due: number }
  | { kind: "claimWithdrawal"; receiver: Address; due: number }
  | { kind: "claimMany"; market: Address; chunk: number; accounts: Address[]; due: number };

export type PlannerMemory = {
  backoffUntil: ReadonlyMap<string, number>;
  treasuryDay: number;
  /** When each action key first became plannable (nextFirstSeen): the spare's delay counts from there. */
  firstSeen: ReadonlyMap<string, number>;
};
export type PlannerConfig = Pick<
  KeeperConfig,
  | "actionDelaySeconds"
  | "listWaitSeconds"
  | "listEarlyClose"
  | "maxQueueItems"
  | "claimTraders"
  | "claimChunk"
  | "bountyClaimMin"
> & {
  /** What the wallet keeps for settling: below it nothing else is sent. */
  reserveWei: bigint;
};

/** Backoff key for one trader account on one market (a payout refused again is retried later). */
export function claimKey(market: Address, account: Address): string {
  return `claim:${market}:${account}`;
}

export function actionKey(a: Action): string {
  switch (a.kind) {
    case "distribute":
    case "sweep":
      return `${a.kind}:${a.market}`;
    case "claimMany":
      return `claimMany:${a.market}:${a.chunk}`;
    case "claimWithdrawal":
      return `claimWithdrawal:${a.receiver}`;
    case "processQueue":
    case "claimBounty":
    case "claimTreasury":
      return a.kind;
    default:
      return `${a.kind}:${a.token}:${a.dayId}`;
  }
}

/** The earliest second the contract accepts settleClose: block.timestamp > closeTs + SETTLE_DELAY (spec §4.3, C31). */
const settleFrom = (d: DaySnap): number => d.closeTs + SETTLE_DELAY + 1;

/** When the day's close became (or becomes) final: due time for everything after settlement. A day settled from a
 *  round is final on the earliest valid settleClose (C6); an expired day after SETTLE_WINDOW. */
export function closeFinalAt(d: DaySnap): number {
  return d.close.final && d.close.roundId === 0n ? d.closeTs + SETTLE_WINDOW + 1 : settleFrom(d);
}

function closeActions(d: DaySnap, now: number): Action[] {
  const id = { token: d.token, dayId: d.dayId };
  if (!d.close.final) {
    if (now < settleFrom(d)) return [];
    return now <= d.closeTs + SETTLE_WINDOW
      ? [{ kind: "settleClose", ...id, due: settleFrom(d) }]
      : [{ kind: "voidExpired", ...id, due: d.closeTs + SETTLE_WINDOW + 1 }];
  }
  return d.markets.some((m) => m.state === State.Trading)
    ? [{ kind: "settle", ...id, count: d.marketCount, due: closeFinalAt(d) }]
    : [];
}

/** The days that the factory takes now and the keeper is meant to list. */
function listable(s: Snapshot, cfg: Pick<PlannerConfig, "listEarlyClose">): Candidate[] {
  if (s.listingPaused) return [];
  const listed = new Set(s.tokens.filter((t) => t.listed).map((t) => t.token));
  return s.candidates.filter(
    (c) =>
      listed.has(c.token) &&
      !c.skipped &&
      (cfg.listEarlyClose || !isEarlyClose(c.openTs, c.closeTs)) &&
      // The factory refuses from an hour before the session's open on (TooLate, settlement spec C37).
      s.now >= c.prevCloseTs &&
      s.now < c.openTs - calendar.LISTING_ENDS_BEFORE_OPEN,
  );
}

/** The days that would be listed now, were it not for a dividend or split step or for another reason to wait. */
export const heldBack = (s: Snapshot, cfg: Pick<PlannerConfig, "listEarlyClose">): Candidate[] =>
  listable(s, cfg).filter((c) => c.step || c.hold);

/** What still stands between the earlier days and a new listing (M1 open decision b; M4 spec §5.6). */
export function pipelinePending(s: Snapshot, beforeDay: number): string[] {
  const out: string[] = [];
  for (const d of s.days) {
    if (d.dayId >= beforeDay) continue;
    const tag = `${d.token}/${d.dayId}`;
    if (!d.close.final) out.push(`${tag}: close not final`);
    for (const m of d.markets) {
      if (m.state === State.Trading) out.push(`${tag}: market ${m.index} not settled`);
      else if (m.live) out.push(`${tag}: market ${m.index} not swept`);
    }
  }
  if (s.pool.maturedQueuePending) out.push("withdrawal queue has matured requests");
  return out;
}

/** The due actions (M4 spec §5). An action is ready once now >= max(due, firstSeen ?? now) + ACTION_DELAY_SECONDS
 *  and its key is not backed off. Counting the delay from when the action first became plannable matters for
 *  state-gated steps: a listing is due at the previous close and a sweep at closeFinalAt, both long before the
 *  primary can send them, so a delay from `due` alone would let the hot spare race the primary. */
export function plan(s: Snapshot, cfg: PlannerConfig, mem: PlannerMemory): Action[] {
  return planWith(s, cfg, mem, false);
}

/** The keys plan() would emit with every delay already served, and those of due actions that were tried before and
 *  only wait for their next try: the spare's delay is served once, not again after every failure. The keeper feeds
 *  them to nextFirstSeen before calling plan(). */
export function plannableKeys(s: Snapshot, cfg: PlannerConfig, mem: PlannerMemory): string[] {
  const waiting: Action[] = [];
  return [...planWith(s, cfg, mem, true, waiting), ...waiting].map(actionKey);
}

/** First-plannable times after a tick: known keys keep their time, new keys get `now`, and keys no longer in `keys`
 *  (plannableKeys) are dropped. */
export function nextFirstSeen(
  prev: ReadonlyMap<string, number>,
  keys: Iterable<string>,
  now: number,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const k of keys) out.set(k, prev.get(k) ?? now);
  return out;
}

function planWith(
  s: Snapshot,
  cfg: PlannerConfig,
  mem: PlannerMemory,
  delayServed: boolean,
  waiting: Action[] = [],
): Action[] {
  const out: Action[] = [];
  /** Not now; a due action that was tried before still counts as waiting. */
  const wait = (a: Action) => {
    if (s.now >= a.due && mem.backoffUntil.has(actionKey(a))) waiting.push(a);
  };
  const ready = (a: Action) => {
    const key = actionKey(a);
    if ((mem.backoffUntil.get(key) ?? 0) > s.now) {
      wait(a);
      return false;
    }
    if (delayServed) return s.now >= a.due;
    return s.now >= Math.max(a.due, mem.firstSeen.get(key) ?? s.now) + cfg.actionDelaySeconds;
  };
  const push = (a: Action) => {
    if (ready(a)) out.push(a);
  };

  for (const d of s.days) closeActions(d, s.now).forEach(push);

  let distributed = false;
  for (const d of s.days) {
    for (const m of d.markets) {
      if (m.state === State.Resolved && m.feeEscrow > 0n) {
        const a: Action = { kind: "distribute", market: m.address, due: closeFinalAt(d) };
        if (ready(a)) {
          out.push(a);
          distributed = true;
        }
      }
    }
  }

  const sweeps: Action[] = [];
  for (const d of s.days) {
    for (const m of d.markets) {
      const needsFees = m.state === State.Resolved && m.feeEscrow > 0n;
      if (m.state !== State.Trading && m.live && !needsFees) {
        sweeps.push({ kind: "sweep", market: m.address, traded: m.traded, due: closeFinalAt(d) });
      }
    }
  }
  // Untraded first, traded last: the last traded sweep opens the deposit window (M7 spec §2).
  sweeps.sort(
    (a, b) => Number(a.kind === "sweep" && a.traded) - Number(b.kind === "sweep" && b.traded),
  );
  sweeps.forEach(distributed ? wait : push);

  // The hot spare (delay > 0) covers what the next day needs and its own bounty claim. The treasury and what is paid out
  // for others (planPayouts) are left to the primary.
  const primary = cfg.actionDelaySeconds === 0;
  // Anybody can make work here that costs the keeper as much as them. The last gas is for settling and listing.
  const spare = s.balance >= cfg.reserveWei;

  // The spare too: until the matured requests are worked off, no day can be listed. So this may use half of what is kept.
  if (
    s.balance >= queueFloor(cfg.reserveWei) &&
    s.pool.tradedLive === 0n &&
    s.pool.maturedQueuePending
  ) {
    // The queue's length, not only its matured part: the contract stops at a request that is not matured.
    const maxItems = Math.max(1, Math.min(cfg.maxQueueItems, s.pool.queued));
    push({ kind: "processQueue", maxItems, due: 0 });
  }

  const listing = new Set<Address>();
  for (const c of listable(s, cfg)) {
    if (listing.has(c.token) || c.step || c.hold) continue;
    const pending = pipelinePending(s, c.dayId);
    const forced = pending.length > 0;
    const due = forced ? c.prevCloseTs + cfg.listWaitSeconds : c.prevCloseTs;
    if (forced && s.now < due) continue;
    const a: Action = { kind: "listDay", token: c.token, dayId: c.dayId, forced, pending, due };
    if (ready(a)) {
      out.push(a);
      listing.add(c.token);
    }
  }

  if (spare && s.bountyOwed > 0n && s.bountyOwed >= cfg.bountyClaimMin) {
    push({ kind: "claimBounty", due: 0 });
  }
  if (spare && primary && s.treasuryOwed > 0n && mem.treasuryDay !== utcDay(s.now)) {
    push({ kind: "claimTreasury", due: 0 });
  }
  return out;
}

/** Working off the withdrawal queue stops here: one request that waits would otherwise stop the listing. */
export const queueFloor = (reserveWei: bigint): bigint => reserveWei / 2n;

/** The steps the reserve is kept for. */
export const ESSENTIAL: ReadonlySet<Action["kind"]> = new Set([
  "settleClose",
  "voidExpired",
  "settle",
  "distribute",
  "sweep",
  "listDay",
]);

/** The payouts found due (payouts.ts), a market's accounts in chunks of CLAIM_CHUNK. */
export function planPayouts(
  due: { claims: { market: Address; accounts: Address[] }[]; receivers: Address[] },
  cfg: Pick<PlannerConfig, "claimChunk">,
): Action[] {
  const out: Action[] = due.receivers.map((receiver) => ({
    kind: "claimWithdrawal",
    receiver,
    due: 0,
  }));
  for (const { market, accounts } of due.claims)
    for (let chunk = 0; chunk * cfg.claimChunk < accounts.length; chunk++)
      out.push({
        kind: "claimMany",
        market,
        chunk,
        accounts: accounts.slice(chunk * cfg.claimChunk, (chunk + 1) * cfg.claimChunk),
        due: 0,
      });
  return out;
}

const SETTLING: ReadonlySet<Action["kind"]> = new Set(["settleClose", "voidExpired", "settle"]);

/** A plan in the order it is run. A tick can end before its plan does (keeper.ts, TICK_BUDGET_MS), and a settleClose is
 *  tried again after at most two minutes, so tokens whose tries are slow to fail could keep the others out of every
 *  tick. Among the steps that settle a day, those with fewer failed tries go ahead, and of those settleClose, whose
 *  window closes. */
export function runOrder(planned: Action[], tries: (key: string) => number): Action[] {
  const settling = planned.filter((a) => SETTLING.has(a.kind));
  const later = (a: Action) => Number(a.kind !== "settleClose");
  settling.sort((a, b) => tries(actionKey(a)) - tries(actionKey(b)) || later(a) - later(b));
  return [...settling, ...planned.filter((a) => !SETTLING.has(a.kind))];
}
