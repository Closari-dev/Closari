import { safeErrorText } from "@closari/core";
import { isInsufficientFunds, revertName, TICK_FAIL_ALERT, tickHealth } from "@closari/service";
import {
  BaseError,
  ContractFunctionRevertedError,
  HttpRequestError,
  RpcRequestError,
  TimeoutError,
} from "viem";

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

/** Expected to clear by itself: wait and try again. ReferenceStale: a bootstrap listing before the feed's next
 *  round. Every other revert is an alert, BadRound and PhaseMismatch included once the executor's own re-search
 *  has failed (the hint disagrees with the contract). */
export const RETRY: ReadonlySet<string> = new Set([
  "NoMarketsOpened",
  "QueuePending",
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

/** `message` is always safeErrorText: never an RPC URL. */
export function classify(err: unknown): { cls: ErrorClass; name?: string; message: string } {
  const message = safeErrorText(err);
  if (isInsufficientFunds(err)) return { cls: "alert", name: "InsufficientFunds", message };
  const name = revertName(err);
  if (name !== undefined) {
    if (BENIGN.has(name)) return { cls: "benign", name, message };
    if (RETRY.has(name)) return { cls: "retry", name, message };
    return { cls: "alert", name, message };
  }
  if (err instanceof BaseError) {
    // A revert with nothing to decode would otherwise look like the RPC error under it and retry forever.
    if (err.walk((e) => e instanceof ContractFunctionRevertedError))
      return { cls: "alert", name: "UnknownRevert", message };
    const net = err.walk(
      (e) =>
        e instanceof HttpRequestError || e instanceof TimeoutError || e instanceof RpcRequestError,
    );
    if (net) return { cls: "retry", name: (net as Error).name, message };
  }
  return { cls: "alert", message };
}
