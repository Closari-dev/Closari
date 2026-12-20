import { HermesAuthError, HermesError } from "@closari/hermes";
import {
  isInsufficientFunds,
  revertName,
  safeErrorText,
  TICK_FAIL_ALERT,
  tickHealth,
} from "@closari/service";
import {
  BaseError,
  ContractFunctionRevertedError,
  HttpRequestError,
  RpcRequestError,
  TimeoutError,
} from "viem";

export { revertName, safeErrorText, TICK_FAIL_ALERT, tickHealth };

export type ErrorClass = "benign" | "retry" | "alert";

/** The state moved on (another settler, the spare, a race): nothing to do. */
export const BENIGN: ReadonlySet<string> = new Set([
  "AlreadyFinal",
  "AlreadyListed",
  "TooEarly",
  "TierNotHigher",
  "AlreadySwept",
  "NotTrading",
  "NotFinal",
]);

/** Expected to clear by itself: wait and try again. */
export const RETRY: ReadonlySet<string> = new Set([
  "NoMarketsOpened",
  "QueuePending",
  "FeesFirst",
  "MarketsTrading",
  "InsufficientFee",
  "ReferenceUpdateRequired",
  // listDay at the cutoff edge (the snapshot was a block early), or a forced listing while a late close improves.
  "TooLate",
  "PreviousDayNotFinal",
]);

export function classify(err: unknown): { cls: ErrorClass; name?: string; message: string } {
  const message = err instanceof BaseError ? err.shortMessage : String(err);
  if (err instanceof HermesAuthError)
    return { cls: "alert", name: "HermesAuthError", message: err.message };
  if (err instanceof HermesError)
    return { cls: "retry", name: "HermesError", message: err.message };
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
