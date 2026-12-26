import { calendar, settlement } from "@closari/core";
import type { AlertSink, RpcName } from "@closari/service";
import { reserveAlertBps } from "@closari/service";
import type { Address } from "viem";
import type { KeeperConfig } from "./config.ts";
import type { TradeSeen } from "./discovery.ts";
import { type Action, queueFloor } from "./planner.ts";
import { type DaySnap, dayKey, type Snapshot } from "./snapshot.ts";
import { adviceFor } from "./stuck.ts";
import { isEarlyClose, VoidReason } from "./time.ts";

/** Seconds after the bell at which a day without DayFinal alerts: 120 s after settlement opens (SETTLE_DELAY, C31). */
const NO_FINAL_SEC = settlement.SETTLE_DELAY + 120;

/** The void reason's name; a number the enum does not know (a newer contract) still alerts. */
function reasonName(n: number): string {
  try {
    return settlement.voidReasonName(n);
  } catch {
    return `reason ${n}`;
  }
}

export type Head = { number: bigint; timestamp: bigint };
/** What each RPC said of its newest block, asked at the same moment; null: nothing in time. Undefined with one RPC. */
export type Heads = Record<RpcName, Head | null | "otherChain"> | undefined;

export type MonitorInput = {
  s: Snapshot;
  /** The head when the keeper started: trades up to it are history, which is not checked. */
  history: bigint;
  newTrades: TradeSeen[];
  blockTime: (bn: bigint) => Promise<number>;
  forced: Action[];
  /** Why the last listDay of a day (dayKey) was refused. */
  refusal: (key: string) => string | undefined;
  /** By dayKey: why the last try to settle a day failed. */
  closeRefusal: (key: string) => string | undefined;
  /** What people call the stock of this address. */
  nameOf: (token: Address) => string;
  /** When a token was put on the allow-list; undefined when no log says. */
  tokenSince: (token: Address) => Promise<number | undefined>;
  /** When an old day was found (old-days.ts); undefined for a recent one. */
  foundAt: (key: string) => number | undefined;
  /** The pool counts a traded market that is nowhere to be found. */
  marketMissing: boolean;
  /** A claim was not paid, because it would have taken the wallet below the reserve. */
  claimsWait: boolean;
  /** The base fee of the newest block: what a unit of gas costs, but for a tip of about a tenth of it. */
  gasPrice: bigint;
  /** One market of a day ended in its tie band. Called on every run; `key` names the token and the day. */
  oneTie: (key: string, fields: Record<string, unknown>) => void;
};

/** A traded market is normally swept minutes after its close, and at the latest once its settle window has closed and
 *  the day has expired. This many seconds after the bell, it is stuck. */
const SWEPT_BY = settlement.SETTLE_WINDOW + 3_600;
/** What paying out one queued request takes, with some room: 40,000 gas in our tests, and the real USDC's own checks on top. */
const QUEUED_GAS = 60_000n;
/** And the rest of an evening, for each listed stock with its market: settling, paying out, sweeping and listing. */
const EVENING_GAS = 2_000_000n;
/** An old day is found and swept within a few ticks. */
const OLD_SWEPT_BY = 600;

/** Consecutive ticks before a silent RPC, or a gap between the two heads, alerts. */
const LASTING = 3;
/** Seconds between the two heads that are worth an alert, and from which on the older one is not asked any more. */
export const GAP_ALERT = 10;
const GAP_AVOID = 30;
/** The newest block may be this old on the wall clock before the keeper calls its nodes, or the chain, stopped. */
export const STALE_AFTER_S = 120;
/** A block from further ahead is not of this chain, or its node's clock is wrong. */
const FUTURE_S = 60;

type Standing = "future" | "old" | "current";
const standing = (h: Head, now: number | null): Standing => {
  const age = now === null ? 0 : now - Number(h.timestamp);
  return age < -FUTURE_S ? "future" : age > STALE_AFTER_S ? "old" : "current";
};

/** Compares the keeper's two RPCs with each other, and says when one of them has stopped answering: the other one hides
 *  that otherwise. */
export class RpcWatch {
  private readonly missed = { primary: 0, secondary: 0 };
  private apart = 0;

  constructor(private readonly alerts: AlertSink) {}

  /** The RPC to leave alone in this tick, if any. `now`: the wall clock in seconds, null where the chain does not keep it. */
  check(heads: Heads, now: number | null): RpcName | null {
    if (!heads) return null;
    for (const which of ["primary", "secondary"] as const) {
      const h = heads[which];
      if (h === "otherChain")
        this.alerts.raise(
          "rpcDown",
          which,
          `the ${which} RPC serves another chain and is not used`,
        );
      else if (h !== null) {
        this.missed[which] = 0;
        this.alerts.resolve("rpcDown", which);
      } else if (++this.missed[which] >= LASTING)
        this.alerts.raise("rpcDown", which, `the ${which} RPC does not answer`, {
          ticks: this.missed[which],
        });
    }
    const { primary, secondary } = heads;
    if (primary === "otherChain") return "primary";
    if (secondary === "otherChain") return "secondary";
    // Silent, or slower than the head may take: passed over only for one that knows the present. One that stands still
    // answers everything, about a time that is over, so then the silent one is asked, however long it takes.
    if (primary === null)
      return secondary === null ? null : this.besideSilent("primary", "secondary", secondary, now);
    if (secondary === null) return this.besideSilent("secondary", "primary", primary, now);

    const ahead = Number(primary.timestamp - secondary.timestamp);
    const gap = Math.abs(ahead);
    this.apart = gap >= GAP_ALERT ? this.apart + 1 : 0;
    if (this.apart >= LASTING)
      this.alerts.raise("rpcHead", null, "the heads of the two RPCs are far apart", {
        seconds: gap,
        behind: ahead > 0 ? "secondary" : "primary",
        head: primary.number,
        head2: secondary.number,
      });
    else if (gap < GAP_ALERT) this.alerts.resolve("rpcHead", null);
    const future = [primary, secondary].map((h) => standing(h, now) === "future");
    // Both from the future: this computer's clock is behind, not they ahead.
    if (future[0] !== future[1]) return future[0] ? "primary" : "secondary";
    if (gap <= GAP_AVOID) return null;
    return ahead > 0 ? "secondary" : "primary";
  }

  private besideSilent(
    silent: RpcName,
    other: RpcName,
    head: Head,
    now: number | null,
  ): RpcName | null {
    const is = standing(head, now);
    return is === "current" ? silent : is === "old" ? other : null;
  }
}

/** Today's and tomorrow's on-chain sessions against @closari/core's NYSE table (Backend §4.1 calendarGuard). */
export function calendarMismatches(s: Snapshot): string[] {
  const out: string[] = [];
  for (const ses of [s.sessions.today, s.sessions.tomorrow]) {
    const iso = calendar.isoOf(ses.dayId);
    if (iso < calendar.COVERED_FROM || iso > calendar.COVERED_TO) continue;
    const want = calendar.sessionFor(iso);
    const [o, c] = want ? [want.openTs, want.closeTs] : [0, 0];
    if (o !== ses.openTs || c !== ses.closeTs)
      out.push(`day ${ses.dayId} (${iso}): chain ${ses.openTs}-${ses.closeTs}, table ${o}-${c}`);
  }
  return out;
}

const isoTime = (ts: number) => new Date(ts * 1_000).toISOString();

/** One day without a result holds up the listing of every stock: the factory takes no new day while a traded market of the last one
 *  is open, and the keeper sweeps all of them before it lists. */
function noResult(d: DaySnap, inp: Pick<MonitorInput, "nameOf" | "closeRefusal">): string {
  const why = inp.closeRefusal(dayKey(d.token, d.dayId)) ?? "no transaction has settled it";
  return `${inp.nameOf(d.token)} has no result for ${calendar.isoOf(d.dayId)} ${NO_FINAL_SEC / 60} minutes after the bell: ${why}. Until it has one, no stock's next day can be listed. If nobody can settle it, the keeper goes on by itself: at ${isoTime(d.closeTs + settlement.SETTLE_WINDOW)}, two hours after the bell, it voids the day (NO_PRICE), sweeps its markets and lists all stocks`;
}

/** The alert checks that send no transaction (M4 spec §6.2). */
export async function runMonitor(
  inp: MonitorInput,
  cfg: Pick<KeeperConfig, "reservedAlertBps" | "listEarlyClose"> & { reserveWei: bigint },
  alerts: AlertSink,
): Promise<void> {
  const { s } = inp;
  for (const d of s.days) {
    const tag = `${d.token}:${d.dayId}`;
    const info = { token: d.token, dayId: d.dayId };
    if (!d.close.final && s.now >= d.closeTs + NO_FINAL_SEC && s.now <= d.closeTs + 86_400)
      alerts.raise(
        "noDayFinal",
        tag,
        noResult(d, inp),
        {
          ...info,
          markets: d.markets.map((m) => m.address),
          why: inp.closeRefusal(dayKey(d.token, d.dayId)),
          voidFrom: isoTime(d.closeTs + settlement.SETTLE_WINDOW),
        },
        { once: true },
      );
    if (d.close.final && d.close.dayVoid !== VoidReason.NONE)
      alerts.raise(
        "dayVoid",
        tag,
        `day void: ${reasonName(d.close.dayVoid)}`,
        { ...info, reason: d.close.dayVoid },
        { once: true },
      );
    const final = d.markets.filter((m) => m.state !== 0);
    const ties = final.filter((m) => m.voidReason === VoidReason.TIE_ZONE).length;
    // Spec §11.1: above a quarter of the day's markets in the band. One alone is normal: at a strike near the price of the listing
    // about one market in nine ends so.
    if (final.length === d.markets.length && ties === 1)
      inp.oneTie(tag, { ...info, markets: final.length });
    if (final.length === d.markets.length && ties > 1 && ties * 4 > final.length)
      alerts.raise(
        "tieZone",
        tag,
        "tie-zone voids above 25% of the day's markets",
        { ...info, ties, markets: final.length },
        { once: true },
      );
  }

  for (const d of s.days) {
    const found = inp.foundAt(dayKey(d.token, d.dayId));
    for (const m of d.markets) {
      if (!m.live || !m.traded) alerts.resolve("marketNotSwept", m.address);
      else if (s.now >= Math.max(d.closeTs + SWEPT_BY, (found ?? 0) + OLD_SWEPT_BY))
        alerts.raise(
          "marketNotSwept",
          m.address,
          "a traded market is not swept: until it is, no day can be listed",
          { token: d.token, dayId: d.dayId, market: m.address, state: m.state },
        );
    }
  }
  if (inp.marketMissing)
    alerts.raise(
      "marketNotSwept",
      null,
      "the pool counts a traded market that is not swept, and the keeper cannot find it: no day can be listed",
      { tradedLiveMarkets: s.pool.tradedLive },
    );
  else alerts.resolve("marketNotSwept", null);

  const listed = new Set(s.tokens.filter((t) => t.listed).map((t) => t.token));
  for (const u of s.unlisted) {
    if (!listed.has(u.token) || u.skipped || u.forStep || s.listingPaused) continue;
    if (!cfg.listEarlyClose && isEarlyClose(u.openTs, u.closeTs)) continue;
    // A token that joined after listing had ended could not have been listed. When that cannot be read, better one alert more.
    const since = await inp.tokenSince(u.token).catch(() => undefined);
    if (since !== undefined && since >= u.openTs - calendar.LISTING_ENDS_BEFORE_OPEN) continue;
    const refusal = inp.refusal(dayKey(u.token, u.dayId));
    alerts.raise(
      "dayNotListed",
      `${u.token}:${u.dayId}`,
      `nobody listed this day by an hour before its session, and it can no longer be listed${adviceFor(refusal)}`,
      { token: u.token, dayId: u.dayId, lastRefusal: refusal ?? "none seen by this keeper" },
    );
  }

  const halts = new Map(
    s.days.flatMap((d) => d.markets.map((m) => [m.address, m.haltTs] as const)),
  );
  const blocks = new Map<Address, Set<bigint>>();
  for (const t of inp.newTrades) {
    if (t.blockNumber <= inp.history || (halts.get(t.market) ?? s.now + 1) > s.now) continue;
    blocks.set(t.market, (blocks.get(t.market) ?? new Set()).add(t.blockNumber));
  }
  // From each market's last trade back to one before its halt: after a gap in the logs there can be thousands.
  for (const [market, seen] of blocks)
    for (const block of [...seen].sort((a, b) => (a < b ? 1 : -1))) {
      if ((await inp.blockTime(block)) < (halts.get(market) as number)) break;
      alerts.raise(
        "lateTrade",
        `${market}:${block}`,
        "trade at or after the halt (I7)",
        { market, block },
        { once: true },
      );
    }

  // Requests that were made today are worked off after the bell, before the next day can be listed. Told now, somebody has the time to
  // send gas money; told when the wallet is empty, it is the evening already.
  const stocks = BigInt(s.tokens.filter((t) => t.listed).length);
  const evening = (BigInt(s.pool.queued) * QUEUED_GAS + stocks * EVENING_GAS) * inp.gasPrice;
  if (s.pool.queued > 0 && s.balance < queueFloor(cfg.reserveWei) + evening)
    alerts.raise(
      "balance",
      "queue",
      "the withdrawal requests that wait need more gas money than the keeper has for them; until they are paid out no day can be listed",
      { balance: s.balance, requests: s.pool.queued, needed: queueFloor(cfg.reserveWei) + evening },
    );
  else alerts.resolve("balance", "queue");
  if (s.balance < cfg.reserveWei || inp.claimsWait)
    alerts.raise("balance", null, "the keeper's gas money is down to what it keeps for settling", {
      balance: s.balance,
      reserve: cfg.reserveWei,
    });
  else alerts.resolve("balance", null);
  if (
    s.pool.navInstant > 0n &&
    s.pool.reserved * 10_000n >
      BigInt(reserveAlertBps(cfg.reservedAlertBps, s.pool.maxReservedBps)) * s.pool.navInstant
  )
    alerts.raise("reserved", null, "pool reserved above the alert level", {
      reserved: s.pool.reserved,
      navInstant: s.pool.navInstant,
    });
  for (const m of calendarMismatches(s))
    alerts.raise(
      "calendar",
      m.split(" ")[1] ?? null,
      "calendar session differs from the NYSE table",
      { detail: m },
    );
  for (const a of inp.forced) {
    if (a.kind === "listDay")
      alerts.raise(
        "listForced",
        `${a.token}:${a.dayId}`,
        "listed at the wait deadline with steps still pending",
        { token: a.token, dayId: a.dayId, pending: a.pending },
        { once: true },
      );
  }
}
