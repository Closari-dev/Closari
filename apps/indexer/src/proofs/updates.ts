import { settlementOracleAbi } from "@closari/core";
import {
  type Address,
  BaseError,
  decodeFunctionData,
  getAddress,
  type Hex,
  TransactionNotFoundError,
  toFunctionSelector,
} from "viem";
import type { CallFrame, Reader, TxRead } from "../reader.ts";

const SUBMIT = toFunctionSelector("submitClose(address,uint32,uint8,bytes[],uint80)");
const RECORD = toFunctionSelector("recordOpen(address,uint32,uint8,bytes[])");

export type FetchedUpdate = {
  source: "calldata" | "trace" | "unavailable";
  updateData: Hex[] | null;
  reason?: string;
};
type Want = { tx: Hex; token: Address; dayId: number; kind: 0 | 1; tier: number };

/** The update bytes of a submitClose/recordOpen call for this (token, day, tier), else null. */
function matchCall(input: Hex, w: Want): Hex[] | null {
  if (input.slice(0, 10) !== (w.kind === 0 ? SUBMIT : RECORD)) return null;
  try {
    const d = decodeFunctionData({ abi: settlementOracleAbi, data: input });
    const [token, dayId, tier, upd] = d.args as unknown as [
      Address,
      number,
      number,
      readonly Hex[],
    ];
    if (getAddress(token) === w.token && Number(dayId) === w.dayId && Number(tier) === w.tier)
      return [...upd];
  } catch {
    // not ours
  }
  return null;
}

/** The frames whose calls took effect: a frame the tracer marks as errored, and everything under it, did not. */
const frames = (f: CallFrame): CallFrame[] =>
  f.error ? [] : [f, ...(f.calls ?? []).flatMap(frames)];

/** Spec §6.6: calldata when the transaction calls the oracle directly; else the call tracer's inner call; else
 *  unavailable with the reason (verification then stops at level 0). */
export async function fetchSubmissionUpdate(
  reader: Reader,
  oracle: Address,
  w: Want,
): Promise<FetchedUpdate> {
  let tx: TxRead;
  try {
    tx = await reader.tx(w.tx);
  } catch (e) {
    // A node that does not have the transaction (yet, or any more) cannot give its bytes; other errors are transient.
    if (e instanceof BaseError && e.walk((x) => x instanceof TransactionNotFoundError) !== null)
      return {
        source: "unavailable",
        updateData: null,
        reason: "the RPC does not have the transaction",
      };
    throw e;
  }
  if (tx.to && getAddress(tx.to) === getAddress(oracle)) {
    const u = matchCall(tx.input, w);
    if (u) return { source: "calldata", updateData: u };
  }
  const trace = await reader.trace(w.tx);
  if (!trace)
    return {
      source: "unavailable",
      updateData: null,
      reason: "the call came through another contract and the RPC offers no trace",
    };
  for (const f of frames(trace)) {
    if (!f.to || getAddress(f.to) !== getAddress(oracle)) continue;
    const u = matchCall(f.input, w);
    if (u) return { source: "trace", updateData: u };
  }
  return {
    source: "unavailable",
    updateData: null,
    reason: "no matching call to the oracle in the trace",
  };
}
