import { revertName } from "@closari/service";
import {
  BaseError,
  ContractFunctionRevertedError,
  ExecutionRevertedError,
  HttpRequestError,
  TimeoutError,
} from "viem";

/** The revert's error name, "unknown" for a revert with no decodable data (an empty revert), or null when the
 *  failure is not a revert at all (an RPC or network error). */
export function revertOf(e: unknown): string | null {
  const name = revertName(e);
  if (name) return name;
  if (
    e instanceof BaseError &&
    e.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ExecutionRevertedError)
  )
    return "unknown";
  return null;
}

const KNOWN = /already known|known transaction|nonce too low/i;

/** A broadcast failure after which the transaction may still be in the mempool: a timeout, a lost connection, or a
 *  node that already holds it (a retried send). The row stays `sent` for the receipt sweep to resolve. */
export function maybeBroadcast(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  if (e.walk((x) => x instanceof TimeoutError || x instanceof HttpRequestError)) return true;
  return (
    e.walk((x) => x instanceof BaseError && KNOWN.test(`${x.shortMessage} ${x.details}`)) !== null
  );
}
