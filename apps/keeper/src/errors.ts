import { HermesAuthError, HermesError } from "@closari/hermes";
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  HttpRequestError,
  InsufficientFundsError,
  RpcRequestError,
  TimeoutError,
} from "viem";
import { ERROR_ABI } from "./abis.ts";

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

export function revertName(err: unknown): string | undefined {
  if (!(err instanceof BaseError)) return undefined;
  const r = err.walk((e) => e instanceof ContractFunctionRevertedError);
  if (!(r instanceof ContractFunctionRevertedError)) return undefined;
  if (r.data?.errorName) return r.data.errorName;
  if (r.raw) {
    try {
      return decodeErrorResult({ abi: ERROR_ABI, data: r.raw }).errorName;
    } catch {
      // fall through
    }
  }
  if (r.reason) return `Error(${r.reason})`;
  return r.signature;
}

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

const FUNDS = /insufficient funds|exceeds transaction sender account balance/i;

/** The signer cannot pay for gas: retrying will not help, someone has to top it up. */
function isInsufficientFunds(err: unknown): boolean {
  if (!(err instanceof BaseError)) return false;
  return (
    err.walk(
      (e) =>
        e instanceof InsufficientFundsError ||
        (e instanceof BaseError && FUNDS.test(`${e.shortMessage} ${e.details}`)),
    ) !== null
  );
}

/** Safe to log or post: viem's short message (its full message can hold the RPC URL, and with it a provider key), or
 *  else only the error's name (a fetch error can hold a webhook URL). Never String(e). */
export function safeErrorText(e: unknown): string {
  if (e instanceof BaseError) return e.shortMessage;
  if (e instanceof Error) return e.name;
  return "unknown";
}

/** Consecutive tick failures at which the keeper raises the `tickFailed` alert. */
export const TICK_FAIL_ALERT = 3;

/** The consecutive-failure count after a tick, and whether to raise `tickFailed` (the alert sink rate limits it). */
export function tickHealth(prev: number, ok: boolean): { failures: number; alert: boolean } {
  const failures = ok ? 0 : prev + 1;
  return { failures, alert: failures >= TICK_FAIL_ALERT };
}
