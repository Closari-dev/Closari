// Shared house pool copy. The site and the MCP server import these sentences, so they say the same.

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
/** The public form of the simulation's result. Never shorten or soften it. */
export const SIMULATION =
  "In our simulation of 30 past trading days with one skilled trader, the pool lost money on 20 of the 30 days, and on average.";
/** `dayBudget`: what the markets of a day can use by the settings in force, in USDG base units; null when not known. */
export function dailyUse(dayBudget: bigint | string | null): string {
  const amount =
    dayBudget === null
      ? "The markets use a part of the pool every trading day, whatever its size; how much could not be read now."
      : `The markets use up to ${usdgText(BigInt(dayBudget))} USDG a day of the pool, whatever its size.`;
  return `${amount} The rest lies unused in the contracts and brings in nothing. Raising the budgets raises the risk; that takes the timelock.`;
}
/** Nobody at Closari: the issuer of USDG can pause the token or freeze a wallet (README, "Honest boundaries"). */
export const CLOSING =
  "The team can close deposits at once. Nobody at Closari can stop withdrawals.";
export const FREEZE_RULE =
  "Once a market of the day has traded, deposits pause from 9:00 ET until the day's traded markets are settled.";
export const QUEUE_RULE =
  "A queued withdrawal has no fee and cannot be cancelled. It is paid, oldest first, when the day's traded markets are settled, or once 24 hours have passed and no traded market is open, as far as the pool's free cash covers it.";
/** Beside the tick. */
export const ACCEPT_RISK = "I have read this. I can lose all of the money that I deposit.";

/** `bps`: the pool's `maxReservedBps`, for all markets that are open together; null when not read. */
export function dayLimit(bps: number | null): string {
  return bps === null
    ? "The contract limits what the open markets can use of the pool together; the limit could not be read now."
    : `The open markets together can use at most ${bps / 100}% of the pool.`;
}
/** `delaySeconds`: the timelock's minDelay(); null when not read. */
export function changesText(delaySeconds: number | null): string {
  const what = "The team can change limits, budgets and price feeds";
  if (delaySeconds === null)
    return `${what} after it announces the change; how long it has to wait could not be read now.`;
  return delaySeconds === 0
    ? `${what} at once: there is no delay now.`
    : `${what} ${durationText(delaySeconds)} after it announces the change.`;
}

/** The least deposit of anybody but the team, in USDG base units. A rule of the API and the site, not of the contract; the
 *  API's POOL_MIN_DEPOSIT can set another one, which `/v1/pool` names. */
export const MIN_DEPOSIT = 5_000_000n;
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
      : `A queued withdrawal must be worth at least ${usdgText(BigInt(minRequest))} USDG at the current value`;
  return `A deposit is at least ${usdgText(BigInt(minDeposit))} USDG. ${least}; whoever holds less leaves by the instant withdrawal, with ${fee}.`;
}

/** Raise it when a point changes its meaning, so that a kept consent can be told from one to the new text. */
export const DISCLOSURE_VERSION = "2026-12-24";
export type PoolDisclosure = { version: string; points: string[]; accept: string };
/** The figures in force; null for each one that could not be read, and then the text says so. */
export type DisclosureFigures = {
  dayBudget: bigint | string | null;
  maxReservedBps: number | null;
  delaySeconds: number | null;
};
export const poolDisclosure = (f: DisclosureFigures): PoolDisclosure => ({
  version: DISCLOSURE_VERSION,
  points: [
    LOSE_ALL,
    SIMULATION,
    dailyUse(f.dayBudget),
    dayLimit(f.maxReservedBps),
    changesText(f.delaySeconds),
    CONTRACT_REVIEW,
    CLOSING,
    FREEZE_RULE,
    QUEUE_RULE,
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
