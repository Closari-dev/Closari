// Shared house pool copy. The site and the MCP server import these sentences, so they say the same.
import { CHAIN_CLOCK, COINBASE_TRUST } from "./settlement/copy.ts";

/** The contracts' review status, shown next to the deposit form. Change this one line when the external review is done. */
export const CONTRACT_REVIEW = "The contracts have not had an external review yet.";

/** The pool's limits are checked when a day is listed, not when a depositor leaves (final contracts review, P2). */
export const EXITS_SHIFT_RISK =
  "If others withdraw after a day's markets are listed, your share of that day's possible loss grows, up to your whole deposit.";

/** Whose money the pool holds. The cap is `depositCap` on the pool; the team's address is not bound by it. */
export const POOL_FUNDING =
  "The Closari team started the pool. While deposits are open, anybody outside the blocked countries can add to it, up to the cap.";

/** What a depositor has to have read before a deposit is made (decision of 2026-12-24). Each surface shows all of it, in this
 *  order and in these words, and puts no rate of growth beside it. */
export const LOSE_ALL =
  "You can lose money, up to all of it. The pool takes the other side of every trade.";
/** The public form of the simulation's result (replay/reports/2026-12-23-base-launch-30.md, all 95 days). Never shorten or soften
 *  it, and make it anew when the launch's stocks or budgets change. */
export const SIMULATION =
  "In our simulation of 95 past trading days on Base (10 August to 23 December 2026) with NVDA, TSLA, AMZN, GOOGL, INTC and MSTR, 2 USDC a market and one skilled trader, the pool lost money on 71 of the 95 days, and on average 2.18 USDC a day.";
/** `dayBudget`: what the markets of a day can use by the settings in force, in USDC base units; null when not known. */
export function dailyUse(dayBudget: bigint | string | null): string {
  const amount =
    dayBudget === null
      ? "The markets use a part of the pool every trading day, whatever its size; how much could not be read now."
      : `The markets use up to ${usdgText(BigInt(dayBudget))} USDC a day of the pool, whatever its size.`;
  return `${amount} The rest lies unused in the contracts and brings in nothing.`;
}
/** What the guardian can move without a notice (docs/guardian-voids.md). */
export const GUARDIAN_VOID =
  "The guardian, also the team, can void a market before trading ends; that can move money between traders and the pool.";
/** Not "nobody can stop withdrawals": free cash, the settlement and the issuer of USDC can. */
export const CLOSING =
  "The team can close deposits at once. Nobody at Closari can switch off withdrawals. An instant withdrawal needs free cash in the pool, and a queued one waits until the day's traded markets are settled. Circle, the issuer of USDC, can freeze the pool's address, pause USDC for everybody and replace USDC's contract code.";
/** Deposits are priced at the open markets' best case, withdrawals at their worst (poolMath.depositQuote). */
export const ENTRY_COST =
  "A deposit can be worth less right after it is made, while trades are open, and is then often refused. The best time is after the day's settlement and before the next day's opening trade.";
/** For one amount: what its shares are worth right after the deposit, in USDC base units. */
export const entryText = (worth: bigint | string): string =>
  `Right after the deposit your shares would be worth ${usdgText(BigInt(worth))} USDC.`;
/** The same with what it costs, for a deposit that costs more than its limit. */
export const entryCostText = (q: { worth: bigint; cost: bigint; costBps: number }): string =>
  `${entryText(q.worth)} That is ${usdgText(q.cost)} USDC (${(q.costBps / 100).toFixed(2)}%) less than you pay, because open trades stretch the pool's price. It settles minutes after the bell.`;
/** Before a deposit that costs more than 1% at once and at most 3%: the depositor has to agree to it. */
export const confirmEntryText = (q: { worth: bigint; cost: bigint }): string =>
  `${entryText(q.worth)} ${usdgText(q.cost)} USDC go to those who are in the pool already. If you wait until after the day's settlement, a deposit does not have this cost.`;
/** Above 3%. `reopensAt`: when the day is settled, in words, for example "16:05 ET"; null when not known. */
export const refusedEntryText = (reopensAt: string | null): string =>
  `Open trades stretch the pool's price: this deposit would cost more than 3% at once. Try again after ${reopensAt ?? "the day's settlement"}${reopensAt ? ", when the day is settled" : ""}.`;
export const FREEZE_RULE =
  "Once a market of the day has traded, deposits pause from 9:00 ET until the day's traded markets are settled.";
export const QUEUE_RULE =
  "A queued withdrawal has no fee and cannot be cancelled. It is paid, oldest first, when the day's traded markets are settled, or once 24 hours have passed and no traded market is open, as far as the pool's free cash covers it.";
/** `minRequest`: the pool's MIN_REQUEST in USDC base units; null when not read. */
export function smallHolding(minRequest: bigint | string | null): string {
  const less = minRequest === null ? "a small amount" : `${usdgText(BigInt(minRequest))} USDC`;
  return `Shares worth less than ${less} cannot be queued. When others have queued so much that the queue takes all of the free cash, whoever holds less has to wait until the evening's last settlement.`;
}
/** Beside the tick. */
export const ACCEPT_RISK = "I have read this. I can lose all of the money that I deposit.";

/** `bps`: the pool's `maxReservedBps`, for all markets that are open together; null when not read. */
export function dayLimit(bps: number | null): string {
  return bps === null
    ? "The contract limits what the open markets can use of the pool together; the limit could not be read now."
    : `The open markets together can use at most ${bps / 100}% of the pool.`;
}
/** What the team can do with notice, and what a thief of its keys could. `delaySeconds`: the timelock's minDelay();
 *  `exitFeeCapBps` and `reservedCapBps`: the pool's EXIT_FEE_BPS_CAP and MAX_RESERVED_BPS_CAP. Null: not read. */
export function changesText(
  f: Pick<DisclosureFigures, "delaySeconds" | "exitFeeCapBps" | "reservedCapBps">,
): string {
  const when =
    f.delaySeconds === null
      ? "With a notice that could not be read now"
      : f.delaySeconds === 0
        ? "At once, for there is no delay now,"
        : `With ${durationText(f.delaySeconds)} of notice`;
  const fee =
    f.exitFeeCapBps === null
      ? "raise the exit fee"
      : `raise the exit fee to ${f.exitFeeCapBps / 100}%`;
  const part =
    f.reservedCapBps === null
      ? "a large part of the pool"
      : `up to ${f.reservedCapBps / 100}% of the pool`;
  return `${when} the team can raise the budgets, choose another price source and ${fee}. If the team's keys were stolen, ${part} could be at risk in one day.`;
}

/** The least deposit of anybody but the team, in USDC base units: somewhat more than the 10 USDC from which on shares can be
 *  queued, so that a small loss does not take a depositor below that at once. A rule of the API and the site, not of the contract; the
 *  API's POOL_MIN_DEPOSIT can set another one, which `/v1/pool` names. */
export const MIN_DEPOSIT = 12_000_000n;
/** The least deposit, and the least worth of a withdrawal request, which the contract sets. Null: not read. */
export function minimumsText(
  minDeposit: bigint | string,
  minRequest: bigint | string | null,
  exitFeeBps: number | null,
): string {
  const fee = exitFeeBps === null ? "its fee" : `its ${exitFeeBps / 100}% fee`;
  const least =
    minRequest === null
      ? "A queued withdrawal has a least worth too, which could not be read now"
      : `A queued withdrawal must be worth at least ${usdgText(BigInt(minRequest))} USDC at the current value`;
  return `A deposit is at least ${usdgText(BigInt(minDeposit))} USDC. ${least}; whoever holds less leaves by the instant withdrawal, with ${fee}.`;
}

/** Raise it when a point changes its meaning, so that a kept consent can be told from one to the new text. */
export const DISCLOSURE_VERSION = "2026-12-26.2";
export type PoolDisclosure = { version: string; points: string[]; accept: string };
/** The figures in force; null for each one that could not be read, and then the text says so. */
export type DisclosureFigures = {
  dayBudget: bigint | string | null;
  maxReservedBps: number | null;
  delaySeconds: number | null;
  exitFeeCapBps: number | null;
  reservedCapBps: number | null;
  minRequest: bigint | string | null;
};
export const poolDisclosure = (f: DisclosureFigures): PoolDisclosure => ({
  version: DISCLOSURE_VERSION,
  points: [
    LOSE_ALL,
    SIMULATION,
    dailyUse(f.dayBudget),
    dayLimit(f.maxReservedBps),
    changesText(f),
    GUARDIAN_VOID,
    COINBASE_TRUST,
    CHAIN_CLOCK,
    ENTRY_COST,
    CONTRACT_REVIEW,
    CLOSING,
    FREEZE_RULE,
    QUEUE_RULE,
    smallHolding(f.minRequest),
  ],
  accept: ACCEPT_RISK,
});

/** Base units as an amount: 9000000 is "9", 9500000 is "9.5". */
function usdgText(v: bigint): string {
  const part = (v % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  const whole = (v / 1_000_000n).toString().replace(/\B(?=(\d{3})+$)/g, ",");
  return part ? `${whole}.${part}` : whole;
}

/** What the owner can and cannot do. The site's settlement guide and the pool page show it; the README's
 *  "Honest boundaries" says the same in more words. */
export const POWERS =
  "No role can move funds or stop a claim. The owner multisig can choose the price feed for days that are not listed yet, and so what they settle on, and it can shorten the delay before a change; each of these changes has to wait out the delay in force.";

/** The timelock delay by phase. Documents name both; a live text puts the delay read from the chain before it. */
export const DELAY_PLAN = "The plan is 1 hour during the launch period and 48 hours after it.";

const unit = (n: number, name: string) => `${n} ${name}${n === 1 ? "" : "s"}`;
export function durationText(seconds: number): string {
  const hours = seconds / 3_600;
  if (Number.isInteger(hours) && hours > 0)
    return hours > 48 && hours % 24 === 0 ? unit(hours / 24, "day") : unit(hours, "hour");
  return seconds > 0 && seconds % 60 === 0 ? unit(seconds / 60, "minute") : unit(seconds, "second");
}

/** What the timelock's minDelay() means for a depositor. Null or absent: the read failed, and no number is given. */
export function delayText(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined)
    return "The delay before a change to the contracts' settings could not be read from the chain.";
  const now =
    seconds === 0
      ? "A change to the contracts' settings has no delay now."
      : `A change to the contracts' settings waits at least ${durationText(seconds)} before it takes effect.`;
  return `${now} ${DELAY_PLAN}`;
}
