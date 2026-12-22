// How far a deploy has come, read from the chain alone. Forge's records of a broadcast are never used: they can be of a
// simulation, of a rehearsal, or behind the chain.
import {
  type Address,
  type Hex,
  isAddressEqual,
  maxUint256,
  type PublicClient,
  parseAbi,
} from "viem";
import { type Contract, deployedContracts, stakingContract } from "./code.ts";
import { type Addresses, isCreated, STEPS } from "./predict.ts";

/** One transaction of a deploy; its place in the list is its nonce. */
export type DeployStep = {
  key: string;
  /** What it creates. The one call of the main deploy, Timelock.initialize, creates nothing. */
  creates: Contract | null;
  to: Address | null;
};

export function mainSteps(
  addresses: Addresses,
  from: { deployer: Address; guardian: Address },
): DeployStep[] {
  const contracts = deployedContracts(addresses, from);
  return STEPS.map((key) => {
    if (!isCreated(key)) return { key, creates: null, to: addresses.timelock };
    const creates = contracts.find(({ at }) => at === addresses[key]) as Contract;
    return { key, creates, to: null };
  });
}
export const stakingSteps = (addresses: Addresses, token: Address): DeployStep[] => [
  {
    key: "staking",
    creates: stakingContract(addresses.staking, token, addresses.timelock),
    to: null,
  },
];

export type Progress =
  /** So many of the steps are on the chain, each with its result. */
  | { state: "sent"; steps: number }
  /** A transaction of this account waits to be mined. */
  | { state: "pending" }
  /** The nonce of this step is used, and its result is not there. */
  | { state: "failed"; step: number };

type Reader = Pick<PublicClient, "getTransactionCount" | "getCode" | "readContract">;
export async function readProgress(
  client: Reader,
  sender: Address,
  steps: readonly DeployStep[],
): Promise<Progress> {
  const [latest, pending] = await Promise.all([
    client.getTransactionCount({ address: sender, blockTag: "latest" }),
    client.getTransactionCount({ address: sender, blockTag: "pending" }),
  ]);
  if (pending > latest) return { state: "pending" };
  const sent = Math.min(latest, steps.length);
  for (const [i, { creates, to }] of steps.slice(0, sent).entries()) {
    const there = creates
      ? ((await client.getCode({ address: creates.at })) ?? "0x") !== "0x"
      : // A timelock that was never initialised answers with the largest number.
        (await client.readContract({
          address: to as Address,
          abi: parseAbi(["function minDelay() view returns (uint256)"]),
          functionName: "minDelay",
        })) !== maxUint256;
    if (!there) return { state: "failed", step: i };
  }
  return { state: "sent", steps: sent };
}

/** What the operator has to do next; null when this run may go on. */
export function nextAction(
  progress: Progress,
  steps: readonly DeployStep[],
  run: { goesOn: boolean; staking: boolean },
): string | null {
  if (progress.state === "pending")
    return "a transaction of this account is still waiting. Run the same command again when it is through";
  if (progress.state === "failed") {
    const what = `transaction ${progress.step} (${steps[progress.step]?.key}) failed, or this account sent something else at that nonce.`;
    return run.staking
      ? `${what} The address that the factory has stored for staking is lost for good. The markets go on without a discount; staking needs a new factory`
      : `${what} This deployer is used up, and what it deployed is of no use. Take a new account as the deployer in the manifest, run launch:predict, ` +
          "review and commit it, and start again. The staking deployer can stay: it has sent nothing";
  }
  if (progress.steps === 0)
    return run.goesOn ? "nothing was sent yet: run it without --continue" : null;
  return run.goesOn
    ? null
    : `${progress.steps} of ${steps.length} transactions are on the chain already: go on with --continue`;
}

export type Found = { hash: Hex; block: number };
type History = Pick<
  PublicClient,
  "getBlockNumber" | "getTransactionCount" | "getBlock" | "getTransactionReceipt"
>;
/**
 * The transactions of the steps, found on the chain by sender and nonce: the block in which the account's nonce passes each
 * step. Every one must have succeeded and must have made the contract, or called the address, of its step.
 */
export async function findTransactions(
  client: History,
  sender: Address,
  steps: readonly DeployStep[],
): Promise<Found[]> {
  const sentBy = (blockNumber: bigint) =>
    client.getTransactionCount({ address: sender, blockNumber });
  const head = await client.getBlockNumber({ cacheTime: 0 });
  if ((await sentBy(head)) < steps.length)
    throw new Error("the node does not show every transaction yet: run it again with --continue");
  // A block before the opening transaction, looked for backwards in growing strides.
  let before = head;
  for (let stride = 1n; before > 0n && (await sentBy(before)) > 0; stride *= 2n)
    before = before > stride ? before - stride : 0n;

  const found: Found[] = [];
  for (const [nonce, { key, creates, to }] of steps.entries()) {
    let [low, high] = [before, head];
    while (high - low > 1n) {
      const middle = (low + high) / 2n;
      if ((await sentBy(middle)) > nonce) high = middle;
      else low = middle;
    }
    before = low;
    const { transactions } = await client.getBlock({
      blockNumber: high,
      includeTransactions: true,
    });
    const tx = transactions.find((t) => isAddressEqual(t.from, sender) && t.nonce === nonce);
    if (!tx) throw new Error(`${key}: no transaction with nonce ${nonce} in block ${high}`);
    const receipt = await client.getTransactionReceipt({ hash: tx.hash });
    if (receipt.status !== "success") throw new Error(`${key}: transaction ${tx.hash} failed`);
    const made = receipt.contractAddress ?? null;
    if (creates && !(made && isAddressEqual(made, creates.at)))
      throw new Error(`${key} is at ${made}, and ${creates.at} was predicted`);
    if (to && !(tx.to && isAddressEqual(tx.to, to)))
      throw new Error(`${key} went to ${tx.to}, not to ${to}`);
    found.push({ hash: tx.hash, block: Number(high) });
  }
  return found;
}
