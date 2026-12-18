import type { TierValue } from "@closari/hermes";
import type { Address } from "viem";
import type { KeeperConfig } from "./config.ts";
import type { DaySnap, Snapshot } from "./snapshot.ts";
import {
  IMPROVE_WINDOW,
  isEarlyClose,
  LIST_CUTOFF,
  OPEN_WINDOW,
  SETTLE_WINDOW,
  State,
  TierN,
  utcDay,
} from "./time.ts";

export type Action =
  | {
      kind: "recordOpen" | "submitClose";
      token: Address;
      dayId: number;
      minTier: TierValue;
      due: number;
    }
  | {
      kind: "finalizeOpen" | "voidNoOpen" | "finalizeClose" | "voidExpired";
      token: Address;
      dayId: number;
      due: number;
    }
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
>;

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

/** When the day's close became (or becomes) final: due time for everything after settlement. */
export function closeFinalAt(d: DaySnap): number {
  if (d.close.tier === TierN.A) return d.close.firstSubmitTs;
  if (d.close.tier === TierN.NONE) return d.closeTs + SETTLE_WINDOW + 1;
  return d.close.firstSubmitTs + IMPROVE_WINDOW;
}

function openActions(d: DaySnap, now: number): Action[] {
  const u = d.upDown;
  const o = d.open;
  if (!u || u.state !== State.Trading || o.final || now < d.openTs) return [];
  const id = { token: d.token, dayId: d.dayId };
  if (o.tier === TierN.NONE) {
    return now <= d.openTs + OPEN_WINDOW
      ? [{ kind: "recordOpen", ...id, minTier: TierN.C, due: d.openTs }]
      : [{ kind: "voidNoOpen", ...id, due: d.openTs + OPEN_WINDOW + 1 }];
  }
  if (now >= o.firstSubmitTs + IMPROVE_WINDOW) {
    return [{ kind: "finalizeOpen", ...id, due: o.firstSubmitTs + IMPROVE_WINDOW }];
  }
  return o.tier < TierN.A
    ? [{ kind: "recordOpen", ...id, minTier: (o.tier + 1) as TierValue, due: o.firstSubmitTs }]
    : [];
}

function closeActions(d: DaySnap, now: number): Action[] {
  const c = d.close;
  const id = { token: d.token, dayId: d.dayId };
  if (!c.final) {
    if (now < d.closeTs) return [];
    if (c.tier === TierN.NONE) {
      return now <= d.closeTs + SETTLE_WINDOW
        ? [{ kind: "submitClose", ...id, minTier: TierN.C, due: d.closeTs }]
        : [{ kind: "voidExpired", ...id, due: d.closeTs + SETTLE_WINDOW + 1 }];
    }
    if (now >= c.firstSubmitTs + IMPROVE_WINDOW) {
      return [{ kind: "finalizeClose", ...id, due: c.firstSubmitTs + IMPROVE_WINDOW }];
    }
    return [
      { kind: "submitClose", ...id, minTier: (c.tier + 1) as TierValue, due: c.firstSubmitTs },
    ];
  }
  return d.markets.some((m) => m.state === State.Trading)
    ? [{ kind: "settle", ...id, count: d.marketCount, due: closeFinalAt(d) }]
    : [];
}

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

/** The keys plan() would emit with every delay already served: the actions plannable now (backoff still applies).
 *  The keeper feeds them to nextFirstSeen before calling plan(). */
export function plannableKeys(s: Snapshot, cfg: PlannerConfig, mem: PlannerMemory): string[] {
  return planWith(s, cfg, mem, true).map(actionKey);
}

/** First-plannable times after a tick: known keys keep their time, new keys get `now`, and keys no longer plannable
 *  are dropped. */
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
): Action[] {
  const out: Action[] = [];
  const ready = (a: Action) => {
    const key = actionKey(a);
    if ((mem.backoffUntil.get(key) ?? 0) > s.now) return false;
    if (delayServed) return s.now >= a.due;
    return s.now >= Math.max(a.due, mem.firstSeen.get(key) ?? s.now) + cfg.actionDelaySeconds;
  };
  const push = (a: Action) => {
    if (ready(a)) out.push(a);
  };

  for (const d of s.days) openActions(d, s.now).forEach(push);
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

  if (!distributed) {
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
    sweeps.forEach(push);
  }

  // The hot spare (delay > 0) covers only the time-critical steps and its own bounty claim; the
  // due-0 pushes (queue, treasury, LP payouts, trader claims) are left to the primary.
  const primary = cfg.actionDelaySeconds === 0;

  if (primary && s.pool.tradedLive === 0n && s.pool.maturedQueuePending) {
    push({ kind: "processQueue", maxItems: cfg.maxQueueItems, due: 0 });
  }

  const listed = new Set(s.tokens.filter((t) => t.listed).map((t) => t.token));
  const listing = new Set<Address>();
  for (const c of s.candidates) {
    if (!listed.has(c.token) || listing.has(c.token) || s.listingPaused || c.skipped) continue;
    if (!cfg.listEarlyClose && isEarlyClose(c.openTs, c.closeTs)) continue;
    if (s.now < c.prevCloseTs || s.now >= c.closeTs - LIST_CUTOFF) continue;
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

  if (s.bountyOwed > 0n && s.bountyOwed >= cfg.bountyClaimMin) {
    push({ kind: "claimBounty", due: 0 });
  }
  if (primary && s.treasuryOwed > 0n && mem.treasuryDay !== utcDay(s.now)) {
    push({ kind: "claimTreasury", due: 0 });
  }
  if (primary) {
    for (const w of s.owedWithdrawals)
      push({ kind: "claimWithdrawal", receiver: w.receiver, due: 0 });
  }
  if (primary && cfg.claimTraders) {
    const markets = [
      ...s.days.flatMap((d) => d.markets.map((m) => ({ market: m.address, claims: m.claims }))),
      ...s.deferredClaims,
    ];
    for (const { market, claims: all } of markets) {
      // Per-account backoff: deferred accounts are dropped before chunking, so a chunk index names a different set
      // of accounts while any account of the market is backed off.
      const claims = all.filter(
        (c) => (mem.backoffUntil.get(claimKey(market, c.account)) ?? 0) <= s.now,
      );
      for (let i = 0; i * cfg.claimChunk < claims.length; i++) {
        const accounts = claims
          .slice(i * cfg.claimChunk, (i + 1) * cfg.claimChunk)
          .map((c) => c.account);
        push({ kind: "claimMany", market, chunk: i, accounts, due: 0 });
      }
    }
  }
  return out;
}
