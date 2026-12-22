import { proof, safeErrorText } from "@closari/core";
import {
  ERROR_ABI,
  isInsufficientFunds,
  revertName,
  TICK_FAIL_ALERT,
  tickHealth,
} from "@closari/service";
import { BaseError, HttpRequestError, RpcRequestError, TimeoutError } from "viem";

export { revertName, safeErrorText, TICK_FAIL_ALERT, tickHealth };
export type ErrorClass = "benign" | "retry" | "alert";

/** The state moved on (another settler, the spare, a race), or the block was still before settlement opens or before
 *  the previous close: nothing to do. */
export const BENIGN: ReadonlySet<string> = new Set([
  "AlreadyFinal",
  "AlreadyListed",
  "TooEarly",
  "AlreadySwept",
  "NotTrading",
  "NotFinal",
]);

/** Expected to clear by itself: wait and try again. ReferenceStale: a listing before the feed's next
 *  round. SweepsPending, ReserveCapExceeded and QueueFirst: a listing before the sweeps and the queue have made
 *  room in the pool (settlement spec C33, C34). Every other revert is an alert, BadRound and PhaseMismatch included once the executor's own re-search
 *  has failed (the hint disagrees with the contract). */
export const RETRY: ReadonlySet<string> = new Set([
  "NoMarketsOpened",
  "QueuePending",
  "SweepsPending",
  "ReserveCapExceeded",
  "QueueFirst",
  "FeesFirst",
  "MarketsTrading",
  "ReferenceStale",
  // listDay at the cutoff edge (the snapshot was a block early), or a settle window that just closed.
  "TooLate",
  "PreviousDayNotFinal",
]);

/** settleClose reverts that mean the proxy moved between the round search and the call (a new round, a phase
 *  switch inside the settle window, spec §16): the executor searches again before it gives up. */
export const STALE_HINT: ReadonlySet<string> = new Set(["BadRound", "PhaseMismatch"]);

const CONTRACT_ERRORS: ReadonlySet<string> = new Set(ERROR_ABI.map((e) => e.name));

/** The call reverted with none of the contracts' own errors: the answer came from a contract they called. */
export function isForeignRevert(err: unknown): boolean {
  const name = revertName(err);
  return proof.isRevert(err) && !(name !== undefined && CONTRACT_ERRORS.has(name));
}

/** `message` is always safeErrorText: never an RPC URL. An error the contracts define has its class above. Any other
 *  viem error is the contract's answer only if core's isRevert says so: viem also wraps a node's own failure (-32603,
 *  a reply missing from a batch) as a revert whose reason is the node's text. Those, transport errors, a receipt that
 *  did not come in time and a block the node does not have yet clear by themselves: retry. */
export function classify(err: unknown): { cls: ErrorClass; name?: string; message: string } {
  const message = safeErrorText(err);
  if (isInsufficientFunds(err)) return { cls: "alert", name: "InsufficientFunds", message };
  const name = revertName(err);
  if (name !== undefined && BENIGN.has(name)) return { cls: "benign", name, message };
  if (name !== undefined && RETRY.has(name)) return { cls: "retry", name, message };
  // Not from viem: a fault of the keeper itself.
  if (!(err instanceof BaseError)) return { cls: "alert", message };
  if (proof.isRevert(err)) return { cls: "alert", name: name ?? "UnknownRevert", message };
  const source =
    err.walk(
      (e) =>
        e instanceof HttpRequestError || e instanceof TimeoutError || e instanceof RpcRequestError,
    ) ?? err.walk();
  return { cls: "retry", name: source.name, message };
}
