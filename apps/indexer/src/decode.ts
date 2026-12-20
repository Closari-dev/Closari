import { type Address, getAddress, type Hex, type Log, parseEventLogs } from "viem";
import { type CoreName, EVENTS_ABI, TOPIC_OWNERS } from "./events.ts";

export type MarketMeta = { token: Address; dayId: number; haltTs: number; n: number };
export type Known = { core: Map<Address, CoreName>; markets: Map<Address, MarketMeta | null> };
export type Decoded = {
  contract: CoreName | "market";
  name: string;
  address: Address;
  block: number;
  blockHash: Hex;
  tx: Hex;
  logIndex: number;
  args: Record<string, unknown>;
};

/** A log from a contract this indexer trusts (a core contract or a known market) that does not decode against
 *  its ABI: never skipped, the page halts so the mismatch is seen. */
export class LogDecodeError extends Error {
  constructor(
    readonly address: Address,
    readonly block: number,
    readonly logIndex: number,
    readonly topic0: string,
  ) {
    super(
      `a log from ${address} (block ${block}, log ${logIndex}, topic ${topic0}) does not decode against its ABI`,
    );
    this.name = "LogDecodeError";
  }
}

const ZERO = "0x0000000000000000000000000000000000000000";

/** Sorts by (block, log index), decodes, and keeps a log only when its emitter is a core contract that owns the
 *  event, or a market learned from DayListed (in an earlier page, or earlier in this one). */
export function decodeLogs(
  logs: readonly Log[],
  known: Known,
): { events: Decoded[]; dropped: number } {
  const sorted = [...logs].sort((a, b) =>
    a.blockNumber === b.blockNumber
      ? (a.logIndex ?? 0) - (b.logIndex ?? 0)
      : (a.blockNumber ?? 0n) < (b.blockNumber ?? 0n)
        ? -1
        : 1,
  );
  const parsed = parseEventLogs({ abi: EVENTS_ABI, logs: sorted, strict: true });
  const events: Decoded[] = [];
  const seen = new Set(parsed.map((p) => `${p.blockNumber}:${p.logIndex}`));
  for (const l of sorted) {
    if (seen.has(`${l.blockNumber}:${l.logIndex}`)) continue;
    const a = getAddress(l.address);
    if (known.core.has(a) || known.markets.has(a))
      throw new LogDecodeError(a, Number(l.blockNumber), Number(l.logIndex), String(l.topics[0]));
  }
  let dropped = logs.length - parsed.length;
  for (const p of parsed) {
    const address = getAddress(p.address);
    const owners = TOPIC_OWNERS.get(p.topics[0] as Hex);
    const core = known.core.get(address);
    const contract: CoreName | "market" | undefined =
      core && owners?.has(core)
        ? core
        : known.markets.has(address) && owners?.has("market")
          ? "market"
          : undefined;
    if (!contract) {
      dropped++;
      continue;
    }
    const args = (p.args ?? {}) as Record<string, unknown>;
    if (contract === "factory" && p.eventName === "DayListed")
      for (const m of args.markets as Address[])
        if (m !== ZERO && !known.markets.has(getAddress(m))) known.markets.set(getAddress(m), null);
    events.push({
      contract,
      name: p.eventName,
      address,
      block: Number(p.blockNumber),
      blockHash: p.blockHash as Hex,
      tx: p.transactionHash as Hex,
      logIndex: Number(p.logIndex),
      args,
    });
  }
  return { events, dropped };
}
