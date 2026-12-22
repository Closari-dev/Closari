import { calendar, settlement } from "@closari/core";
import type { AlertSink } from "@closari/service";
import type { Address } from "viem";
import type { KeeperConfig } from "./config.ts";
import type { TradeSeen } from "./discovery.ts";
import type { Action } from "./planner.ts";
import type { Snapshot } from "./snapshot.ts";
import { VoidReason } from "./time.ts";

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

/** The head block of each RPC, read at the same moment; null: no answer. Undefined with one RPC. */
export type Heads = { primary: bigint | null; secondary: bigint | null } | undefined;

export type MonitorInput = {
  s: Snapshot;
  /** The head when the keeper started: trades up to it are history, which is not checked. */
  history: bigint;
  newTrades: TradeSeen[];
  blockTime: (bn: bigint) => Promise<number>;
  forced: Action[];
};

/** Consecutive ticks without an answer from one RPC before it alerts. */
const RPC_DOWN_AFTER = 3;

/** Compares the keeper's two RPCs with each other, and says when one of them has stopped answering: the other one hides
 *  that otherwise. */
export class RpcWatch {
  private readonly missed = { primary: 0, secondary: 0 };

  constructor(private readonly alerts: AlertSink) {}

  check(heads: Heads): void {
    if (!heads) return;
    for (const which of ["primary", "secondary"] as const) {
      if (heads[which] !== null) {
        this.missed[which] = 0;
        this.alerts.resolve("rpcDown", which);
      } else if (++this.missed[which] >= RPC_DOWN_AFTER)
        this.alerts.raise("rpcDown", which, `the ${which} RPC does not answer`, {
          ticks: this.missed[which],
        });
    }
    const { primary, secondary } = heads;
    if (primary === null || secondary === null) return;
    const gap = primary > secondary ? primary - secondary : secondary - primary;
    if (gap > 20n)
      this.alerts.raise("rpcHead", null, "the two RPCs disagree on the head block", {
        head: primary,
        head2: secondary,
      });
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

/** The alert checks that send no transaction (M4 spec §6.2). */
export async function runMonitor(
  inp: MonitorInput,
  cfg: Pick<KeeperConfig, "minBalanceWei" | "reservedAlertBps">,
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
        `no DayFinal by the bell + ${NO_FINAL_SEC} s (settlement opens at the bell + ${settlement.SETTLE_DELAY} s)`,
        info,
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
    // Spec §11.1: above a quarter of the day's markets in the band (the launch template expects about 6% of ABOVE
    // and 25% of RANGE markets).
    if (final.length > 0 && final.length === d.markets.length && ties * 4 > final.length)
      alerts.raise(
        "tieZone",
        tag,
        "tie-zone voids above 25% of the day's markets",
        { ...info, ties, markets: final.length },
        { once: true },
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

  if (s.balance < cfg.minBalanceWei)
    alerts.raise("balance", null, "keeper balance low", { balance: s.balance });
  if (
    s.pool.navInstant > 0n &&
    s.pool.reserved * 10_000n > BigInt(cfg.reservedAlertBps) * s.pool.navInstant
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
