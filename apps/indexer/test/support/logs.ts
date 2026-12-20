import {
  type Abi,
  type Address,
  encodeAbiParameters,
  encodeEventTopics,
  getAbiItem,
  getAddress,
  type Hex,
  keccak256,
  type Log,
  toHex,
} from "viem";

/** A test address in EIP-55 form, as every row and handler returns them. */
export const A = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
/** Wed 2026-11-25 12:00 UTC (07:00 ET), the keeper e2e genesis; block n is at T0 + 12n. */
export const T0 = 1_795_608_000;
export const blockHash = (n: number): Hex => keccak256(toHex(`block:${n}`));
export const txOf = (block: number): Hex => keccak256(toHex(`tx:${block}`));

/** A raw log as eth_getLogs returns it (formatted), encoded from the event's ABI. One transaction per block. */
export function fakeLog(
  abi: Abi,
  eventName: string,
  args: Record<string, unknown>,
  at: { address: Address; block: number; logIndex: number; tx?: Hex },
): Log {
  const item = getAbiItem({ abi, name: eventName }) as unknown as {
    inputs: { name: string; type: string; indexed?: boolean; components?: unknown[] }[];
  };
  const topics = encodeEventTopics({ abi, eventName, args } as never) as Hex[];
  const data = item.inputs.filter((i) => !i.indexed);
  return {
    address: at.address,
    topics: topics as [Hex, ...Hex[]],
    data: encodeAbiParameters(data as never, data.map((i) => args[i.name]) as never),
    blockNumber: BigInt(at.block),
    blockHash: blockHash(at.block),
    transactionHash: at.tx ?? txOf(at.block),
    transactionIndex: 0,
    logIndex: at.logIndex,
    removed: false,
  } as Log;
}
