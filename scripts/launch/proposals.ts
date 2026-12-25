// The timelock's proposals, read from its events and its state.
import { timelock } from "@closari/core";
import { type Address, getAbiItem, type Hex, type PublicClient } from "viem";

const { timelockAbi, OPERATION } = timelock;
const EVENTS = [
  getAbiItem({ abi: timelockAbi, name: "Proposed" }),
  getAbiItem({ abi: timelockAbi, name: "Executed" }),
] as const;

type Reader = Pick<PublicClient, "getLogs" | "readContract">;
export type Operation = { id: Hex; executionData: Hex };
/** The blocks of one request, as many as Base's public nodes take. Base has 432,000 a day: nine requests for each day since the deploy. */
export const LOG_SPAN = 50_000n;
/** Every proposal made and every one executed between two blocks. A provider that takes fewer blocks at once gets fewer. */
export async function operations(
  client: Reader,
  address: Address,
  from: bigint,
  to: bigint,
  print: (line: string) => void = () => {},
): Promise<{ proposed: Operation[]; executed: Operation[] }> {
  const found = { Proposed: new Map<Hex, Operation>(), Executed: new Map<Hex, Operation>() };
  let span = LOG_SPAN;
  for (let at = from; at <= to; ) {
    const end = at + span - 1n < to ? at + span - 1n : to;
    try {
      const logs = await client.getLogs({
        ...{ address, events: EVENTS, fromBlock: at, toBlock: end, strict: true },
      });
      for (const { eventName, args } of logs)
        found[eventName].set(args.id, { id: args.id, executionData: args.executionData });
      at = end + 1n;
    } catch (e) {
      if (span === 1n) throw e;
      span = span / 4n || 1n;
      const requests = (to - at) / span + 1n;
      print(`the RPC refused a search: now ${span} blocks at once, ${requests} requests at most`);
    }
  }
  return { proposed: [...found.Proposed.values()], executed: [...found.Executed.values()] };
}

export type Pending = { id: Hex; ready: bigint };
/** Those that somebody can still execute, now or later, as of `block`. */
export async function stillPending(
  client: Reader,
  address: Address,
  proposed: readonly Pick<Operation, "id">[],
  block: bigint,
): Promise<Pending[]> {
  const pending: Pending[] = [];
  for (const { id } of proposed) {
    const read = { address, abi: timelockAbi, args: [id], blockNumber: block } as const;
    const state = await client.readContract({ ...read, functionName: "operationState" });
    if (state !== OPERATION.waiting && state !== OPERATION.ready) continue;
    const ready = await client.readContract({ ...read, functionName: "readyTimestamp" });
    pending.push({ id, ready });
  }
  return pending;
}
