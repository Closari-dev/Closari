import { HermesAuthError, HermesError } from "@closari/hermes";
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  HttpRequestError,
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
  const name = revertName(err);
  if (name !== undefined) {
    if (BENIGN.has(name)) return { cls: "benign", name, message };
    if (RETRY.has(name)) return { cls: "retry", name, message };
    return { cls: "alert", name, message };
  }
  if (err instanceof BaseError) {
    const net = err.walk(
      (e) =>
        e instanceof HttpRequestError || e instanceof TimeoutError || e instanceof RpcRequestError,
    );
    if (net) return { cls: "retry", name: (net as Error).name, message };
  }
  return { cls: "alert", message };
}
