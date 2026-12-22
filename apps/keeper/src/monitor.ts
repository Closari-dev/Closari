import { calendar, settlement } from "@closari/core";
import type { AlertSink } from "@closari/service";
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

export type MonitorInput = {
  s: Snapshot;
  /** The previous tick's block time; null on the first tick (history is not checked for late trades). */
  prevNow: number | null;
  newTrades: TradeSeen[];
  blockTime: (bn: bigint) => Promise<number>;
  head2: bigint | null;
  forced: Action[];
};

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

  if (inp.prevNow !== null) {
    const halts = new Map(
      s.days.flatMap((d) => d.markets.map((m) => [m.address, m.haltTs] as const)),
    );
    for (const t of inp.newTrades) {
      const halt = halts.get(t.market);
      if (halt === undefined || halt > s.now) continue;
      const ts = halt <= inp.prevNow ? inp.prevNow : await inp.blockTime(t.blockNumber);
      if (ts >= halt)
        alerts.raise(
          "lateTrade",
          `${t.market}:${t.blockNumber}`,
          "trade at or after the halt (I7)",
          { market: t.market, block: t.blockNumber },
          { once: true },
        );
    }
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
  if (inp.head2 !== null) {
    const gap = inp.head2 > s.blockNumber ? inp.head2 - s.blockNumber : s.blockNumber - inp.head2;
    if (gap > 20n)
      alerts.raise("rpcHead", null, "the two RPCs disagree on the head block", {
        head: s.blockNumber,
        head2: inp.head2,
      });
  }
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
