// The timelock's proposals, read from its events and its state, and whether the guardian has opened listing.
import { marketFactoryAbi, timelock } from "@closari/core";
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
type Span = { fromBlock: bigint; toBlock: bigint };
/** Goes through the blocks from `from` to `to` in parts. A provider that takes fewer blocks at once gets fewer. */
async function inSpans(
  from: bigint,
  to: bigint,
  print: (line: string) => void,
  search: (span: Span) => Promise<void>,
): Promise<void> {
  let span = LOG_SPAN;
  for (let at = from; at <= to; ) {
    const end = at + span - 1n < to ? at + span - 1n : to;
    try {
      await search({ fromBlock: at, toBlock: end });
      at = end + 1n;
    } catch (e) {
      if (span === 1n) throw e;
      span = span / 4n || 1n;
      const requests = (to - at) / span + 1n;
      print(`the RPC refused a search: now ${span} blocks at once, ${requests} requests at most`);
    }
  }
}
/** Every proposal made and every one executed between two blocks. */
export async function operations(
  client: Reader,
  address: Address,
  from: bigint,
  to: bigint,
  print: (line: string) => void = () => {},
): Promise<{ proposed: Operation[]; executed: Operation[] }> {
  const found = { Proposed: new Map<Hex, Operation>(), Executed: new Map<Hex, Operation>() };
  await inSpans(from, to, print, async (span) => {
    const logs = await client.getLogs({ address, events: EVENTS, ...span, strict: true });
    for (const { eventName, args } of logs)
      found[eventName].set(args.id, { id: args.id, executionData: args.executionData });
  });
  return { proposed: [...found.Proposed.values()], executed: [...found.Executed.values()] };
}
const PAUSED = getAbiItem({ abi: marketFactoryAbi, name: "ListingPaused" });
/** Whether the guardian has ever opened listing again after a pause: the launch's step 7. */
export async function wasResumed(
  client: Reader,
  factory: Address,
  from: bigint,
  to: bigint,
  print: (line: string) => void = () => {},
): Promise<boolean> {
  let resumed = false;
  await inSpans(from, to, print, async (span) => {
    const logs = await client.getLogs({ address: factory, event: PAUSED, ...span, strict: true });
    resumed ||= logs.some(({ args }) => args.paused === false);
  });
  return resumed;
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
