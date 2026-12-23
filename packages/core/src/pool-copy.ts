// Shared house pool copy. The site and the MCP server import these sentences, so they say the same.

/** The contracts' review status, shown next to the deposit form. Change this one line when the external review is done. */
export const CONTRACT_REVIEW = "The contracts have not had an external review yet.";

/** The pool's limits are checked when a day is listed, not when a depositor leaves (final contracts review, P2). */
export const EXITS_SHIFT_RISK =
  "If others withdraw after a day's markets are listed, your share of that day's possible loss grows, up to your whole deposit.";

/** Who funds the pool (M9 H3): the contract refuses every other depositor. */
export const POOL_FUNDING =
  "The Closari team funds the pool. It takes no deposits from anyone else.";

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
