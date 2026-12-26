// Two settings change on a day that follows from the launch day: the base fee rises to the full one, and the timelock gets its
// final delay. Nothing on the chain does either by itself, and the site has announced the fee. So a step makes each of them, and
// launch:post-config and launch:check name them from a week before.
import { calendar, timelock } from "@closari/core";
import type { CompleteManifest } from "./input.ts";

type Fees = Pick<CompleteManifest, "fees">;
type Dates = Fees & Pick<CompleteManifest, "timelock">;
const DAY = 86_400n;
const NOTICE = 7n * DAY;

/** The first moment of a day in New York. */
const startOf = (iso: string): bigint => BigInt(calendar.etToUtcSeconds(iso, 0, 0));
const percent = (bps: number) => `${bps / 100}%`;
const utc = (ts: bigint) => `${new Date(Number(ts) * 1_000).toISOString().slice(0, 16)} UTC`;
const rises = ({ fees }: Fees) => fees.baseFeeBps !== fees.launchPeriod.baseFeeBps;

/** The manifest once the full fee is in force: every check then compares the chain with that one. */
export const withFullFee = <T extends Fees>(m: T): T => ({
  ...m,
  fees: { ...m.fees, launchPeriod: { ...m.fees.launchPeriod, baseFeeBps: m.fees.baseFeeBps } },
});
/** What the chain should have now. The full fee is right from its day on, and before that day it is a fault. */
export const asOfNow = <T extends Fees>(m: T, base: number, now: bigint): T =>
  base === m.fees.baseFeeBps && now >= startOf(m.fees.launchPeriod.endDate) ? withFullFee(m) : m;

/** Why the full fee cannot be proposed yet: once the delay is over anybody can execute it, also before its day. */
export function fullFeeProblem(m: Fees, delay: bigint, now: bigint): string | null {
  const { endDate } = m.fees.launchPeriod;
  const from = startOf(endDate) - delay;
  return now >= from
    ? null
    : `the full fee is announced for ${endDate}, and anybody could execute this proposal before that day: make it from ${utc(from)} on`;
}

export type Due = { item: string; text: string };
/** What is due within a week, or overdue. `base` is the fee on the chain, `delay` the one in force. */
export function dueSoon(m: Dates, base: number, delay: bigint, now: bigint): Due[] {
  const due: Due[] = [];
  const { endDate } = m.fees.launchPeriod;
  const [fee, wait] = [startOf(endDate), timelock.duration(delay)];
  if (rises(m) && base !== m.fees.baseFeeBps && now >= fee - NOTICE)
    due.push({
      item: "full fee",
      text: `${now >= fee ? "OVERDUE: " : ""}the base fee of ${percent(m.fees.baseFeeBps)} was announced for ${endDate}. The owner signs it from ${utc(fee - delay)} on, and anybody executes it ${wait} later: bun run launch:batch --full-fee`,
    });
  const final = BigInt(m.timelock.delaySeconds);
  const last = startOf(m.timelock.finalDelayBy) + DAY;
  if (delay !== final && now >= last - DAY - NOTICE)
    due.push({
      item: "final delay",
      text: `${now >= last ? "OVERDUE: " : ""}the timelock's delay of ${timelock.duration(final)} is due by ${m.timelock.finalDelayBy}. The owner signs it, and anybody executes it ${wait} later: bun run launch:batch --final-delay`,
    });
  return due;
}
