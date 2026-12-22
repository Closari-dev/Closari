import { proof } from "@closari/core";
import { revertName } from "@closari/service";
import {
  BaseError,
  ContractFunctionRevertedError,
  ExecutionRevertedError,
  HttpRequestError,
  NonceTooLowError,
  TimeoutError,
} from "viem";

/** The revert's error name, "unknown" for a revert with no decodable data (an empty revert), or null when the
 *  failure is not a revert at all (an RPC or network error). viem reports a node's internal error (-32603) as a revert
 *  too, with the node's text as its reason: core's isRevert tells the two apart. */
export function revertOf(e: unknown): string | null {
  if (!proof.isRevert(e)) return null;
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
 *  node that reports the nonce or the transaction as already seen (a retried send). */
export function maybeBroadcast(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  if (e.walk((x) => x instanceof TimeoutError || x instanceof HttpRequestError)) return true;
  return nodeSawIt(e);
}

/** The node answered that the nonce or the transaction is already known. Whether this transaction is the one it
 *  holds is not certain ("nonce too low" can mean another transaction took the nonce): the caller asks for the hash. */
export function nodeSawIt(e: unknown): boolean {
  return (
    e instanceof BaseError &&
    e.walk(
      (x) =>
        x instanceof NonceTooLowError ||
        (x instanceof BaseError && KNOWN.test(`${x.shortMessage} ${x.details}`)),
    ) !== null
  );
}
