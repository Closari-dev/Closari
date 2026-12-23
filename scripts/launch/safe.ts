// Was a multisig made as Safe's own app makes one? Its owners, threshold, modules and guards are read by the deploy script,
// but whoever creates a Safe can run code in it: a contract of their own as its implementation at the start, or any code in
// its setup. That code can write an owner or a module that no getter shows, and leave the genuine Safe behind. Only the
// creation transaction tells. After it nothing can change a Safe whose nonce is 0.
import {
  type Address,
  decodeAbiParameters,
  type Hex,
  isAddressEqual,
  keccak256,
  type Log,
  type PublicClient,
  toEventSelector,
  zeroAddress,
} from "viem";
import { PINNED } from "./input.ts";

const { factories, implementations, l2Setups } = PINNED.safe;
const PROXY_CREATION = toEventSelector("ProxyCreation(address,address)");
const SAFE_SETUP = toEventSelector("SafeSetup(address,address[],uint256,address,address)");
/** SafeToL2Setup, which the app runs in the setup, writes the implementation for this kind of chain and says so. */
const CHANGED_MASTER_COPY = toEventSelector("ChangedMasterCopy(address)");

type Pins = { addresses: string[]; codeHashes: string[] };
const isPinned = ({ addresses }: Pins, at: Address): boolean =>
  addresses.some((a) => isAddressEqual(a as Address, at));
const addressIn = (word: Hex): Address => `0x${word.slice(-40)}`;

/** The proxy and its implementation. Version 1.3.0 has both in the data; later ones have the proxy as a topic. */
function createdProxy({ topics, data }: Pick<Log, "topics" | "data">): [Address, Address] {
  const [, topic] = topics;
  if (topic) return [addressIn(topic), decodeAbiParameters([{ type: "address" }], data)[0]];
  const [proxy, implementation] = decodeAbiParameters(
    [{ type: "address" }, { type: "address" }],
    data,
  );
  return [proxy, implementation];
}

type CreationLog = Pick<Log, "address" | "topics" | "data"> & { transactionHash: Hex | null };
/** What is wrong with a Safe's creation, from the logs of the block in which its code appeared; null when nothing is. */
export function creationFault(safe: Address, logs: readonly CreationLog[]): string | null {
  const created = logs.filter(
    ({ address, topics }) =>
      topics[0] === PROXY_CREATION && isPinned(factories, address as Address),
  );
  const own = created.filter((log) => isAddressEqual(createdProxy(log)[0], safe));
  const [creation] = own;
  if (!creation || own.length !== 1) return "no factory of Safe made it";
  const [, implementation] = createdProxy(creation);
  if (!isPinned(implementations, implementation))
    return `it was made with the implementation ${implementation}, which is not Safe's`;

  const inside = logs.filter(
    ({ address, transactionHash }) =>
      isAddressEqual(address as Address, safe) && transactionHash === creation.transactionHash,
  );
  const setups = inside.filter(({ topics }) => topics[0] === SAFE_SETUP);
  const [setup] = setups;
  if (!setup || setups.length !== 1) return "it was not set up in the transaction that made it";
  const [, , initializer] = decodeAbiParameters(
    [{ type: "address[]" }, { type: "uint256" }, { type: "address" }, { type: "address" }],
    setup.data,
  );
  if (!isAddressEqual(initializer, zeroAddress) && !isPinned(l2Setups, initializer))
    return `its setup ran the code at ${initializer}, which is not Safe's`;
  for (const { data } of inside.filter(({ topics }) => topics[0] === CHANGED_MASTER_COPY)) {
    const [changed] = decodeAbiParameters([{ type: "address" }], data);
    if (!isPinned(implementations, changed))
      return `its setup changed the implementation to ${changed}, which is not Safe's`;
  }
  return null;
}

type History = Pick<PublicClient, "getBlockNumber" | "getCode" | "getLogs">;
/** The block in which the code at `address` appeared. A Safe cannot be destroyed, so the code stays from then on. */
async function creationBlock(client: History, address: Address, head: bigint): Promise<bigint> {
  const exists = async (blockNumber: bigint) =>
    ((await client.getCode({ address, blockNumber })) ?? "0x") !== "0x";
  let low = head;
  for (let stride = 1n; low > 0n && (await exists(low)); stride *= 2n)
    low = low > stride ? low - stride : 0n;
  let high = head;
  while (high - low > 1n) {
    const middle = (low + high) / 2n;
    if (await exists(middle)) high = middle;
    else low = middle;
  }
  return high;
}

/** Reads the creation of a Safe from the chain. Needs a node with the state of past blocks, back to that day. */
export async function checkCreation(client: History, safe: Address): Promise<string | null> {
  const head = await client.getBlockNumber({ cacheTime: 0 });
  if (((await client.getCode({ address: safe, blockNumber: head })) ?? "0x") === "0x")
    return "it has no code";
  for (const { addresses, codeHashes } of [factories, l2Setups])
    for (const [i, address] of addresses.entries()) {
      const code = await client.getCode({ address: address as Address, blockNumber: head });
      // One that is not on this chain cannot have made anything here.
      if (code && code !== "0x" && keccak256(code) !== codeHashes[i])
        return `the code at ${address} is not Safe's`;
    }
  const block = await creationBlock(client, safe, head);
  const logs = await client.getLogs({
    address: [...(factories.addresses as Address[]), safe],
    fromBlock: block,
    toBlock: block,
  });
  return creationFault(safe, logs);
}
