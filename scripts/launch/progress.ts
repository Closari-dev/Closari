// How far a deploy has come, read from the chain alone. Forge's records of a broadcast are never used: they can be of a
// simulation, of a rehearsal, or behind the chain.
//
// An RPC can be several nodes, and one of them can be behind. So the reads that belong together name one block, and a step
// counts as failed only when its transaction was found and says so.
import { setTimeout as sleep } from "node:timers/promises";
import {
  type Address,
  encodeDeployData,
  encodeFunctionData,
  type Hex,
  isAddressEqual,
  keccak256,
  maxUint256,
  type PublicClient,
  parseAbi,
  TransactionReceiptNotFoundError,
  toHex,
} from "viem";
import { type Contract, type DeployValues, deployedContracts, stakingContract } from "./code.ts";
import { linkedCreation, readArtifact } from "./hashes.ts";
import { type Addresses, isCreated, STEPS } from "./predict.ts";

/** One transaction of a deploy; its place in the list is its nonce. */
export type DeployStep = {
  key: string;
  /** What it creates. The one call of the main deploy, Timelock.initialize, creates nothing. */
  creates: Contract | null;
  call: { to: Address; data: Hex } | null;
};

const TIMELOCK = parseAbi([
  "function initialize(uint256 initialMinDelay, address initialAdmin, address[] proposers, address[] executors, address[] cancellers)",
  "function minDelay() view returns (uint256)",
]);
/** Solady takes this holder of the executor role as "anyone". */
const ANYONE = "0x0303030303030303030303030303030303030303";

export function mainSteps(addresses: Addresses, from: DeployValues, out?: string): DeployStep[] {
  const contracts = deployedContracts(addresses, from, out);
  return STEPS.map((key) => {
    if (isCreated(key)) {
      const creates = contracts.find(({ at }) => at === addresses[key]) as Contract;
      return { key, creates, call: null };
    }
    const data = encodeFunctionData({
      abi: TIMELOCK,
      functionName: "initialize",
      args: [0n, `0x${"0".repeat(40)}`, [from.owner], [ANYONE], [from.owner, from.guardian]],
    });
    return { key, creates: null, call: { to: addresses.timelock, data } };
  });
}
export const stakingSteps = (addresses: Addresses, token: Address): DeployStep[] => [
  {
    key: "staking",
    creates: stakingContract(addresses.staking, token, addresses.timelock),
    call: null,
  },
];

/** The exact input of a step's transaction: this build's code and this manifest's constructor values. */
export function stepInput(
  { creates, call }: DeployStep,
  libraries: Record<string, Address>,
  out: string,
): Hex {
  if (call) return call.data;
  if (!creates) throw new Error("a step without a contract and without a call");
  const artifact = readArtifact(creates.name, out);
  const bytecode: Hex = `0x${linkedCreation(artifact, libraries)}`;
  return encodeDeployData({ abi: artifact.abi, bytecode, args: creates.args });
}

// ----------------------------------------------------------------------------------------- one transaction by its nonce

type History = Pick<
  PublicClient,
  "getBlockNumber" | "getTransactionCount" | "getBlock" | "getTransactionReceipt"
>;
export type Found = { hash: Hex; block: bigint; input: Hex };
/**
 * The transaction with which `sender` used the nonce, found by the block in which the account's nonce passes it. `after` is
 * a block before it, if one is known. Needs a node that still has the state of those blocks.
 */
export async function findTransaction(
  client: History,
  sender: Address,
  nonce: number,
  head: bigint,
  after?: bigint,
): Promise<{ hash: Hex; block: bigint }> {
  const sentBy = (blockNumber: bigint) =>
    client.getTransactionCount({ address: sender, blockNumber });
  let low = after ?? head;
  for (let stride = 1n; low > 0n && (await sentBy(low)) > nonce; stride *= 2n)
    low = low > stride ? low - stride : 0n;
  let high = head;
  while (high - low > 1n) {
    const middle = (low + high) / 2n;
    if ((await sentBy(middle)) > nonce) high = middle;
    else low = middle;
  }
  const { transactions } = await client.getBlock({ blockNumber: high, includeTransactions: true });
  const tx = transactions.find((t) => isAddressEqual(t.from, sender) && t.nonce === nonce);
  if (!tx) throw new Error(`no transaction of ${sender} with nonce ${nonce} in block ${high}`);
  return { hash: tx.hash, block: high };
}

/** What is wrong with the transaction of a step; null when it succeeded and did what the step does. */
function wrongWith(
  { creates, call }: DeployStep,
  tx: { to: Address | null },
  receipt: { status: string; contractAddress?: Address | null },
): string | null {
  if (receipt.status !== "success") return "failed";
  const made = receipt.contractAddress ?? null;
  if (creates && !(made && isAddressEqual(made, creates.at)))
    return `made ${made ?? "no contract"}, and ${creates.at} was predicted`;
  if (call && !(tx.to && isAddressEqual(tx.to, call.to)))
    return `went to ${tx.to}, not to ${call.to}`;
  return null;
}

// ------------------------------------------------------------------------------------------------------------ progress

export type Progress =
  /** So many of the steps are on the chain, each with its result, at this block. */
  | { state: "sent"; steps: number; block: bigint }
  /** A transaction of this account waits to be mined. */
  | { state: "pending" }
  /** The transaction with this step's nonce was found, and it did not do what the step does. */
  | { state: "failed"; step: number; reason: string }
  /** The nonce of this step is used, and the node does not show its result or its transaction yet. */
  | { state: "unclear"; step: number };

type Chain = History & Pick<PublicClient, "getCode" | "readContract" | "getTransaction">;
export type Patience = { tries: number; waitMs: number };
const PATIENCE: Patience = { tries: 6, waitMs: 1_500 };

/**
 * Reads the progress until it is clear, and until `atLeast` steps are there. A read that fails counts as unclear: a node that
 * is behind does not know the block that another one named. The last answer stands, or the last error.
 */
export async function readProgress(
  client: Chain,
  sender: Address,
  steps: readonly DeployStep[],
  atLeast = 0,
  { tries, waitMs }: Patience = PATIENCE,
): Promise<Progress> {
  let last: Progress | null = null;
  let error: unknown;
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(waitMs);
    try {
      last = await readOnce(client, sender, steps);
      const settled = last.state === "sent" ? last.steps >= atLeast : last.state === "failed";
      if (settled) return last;
    } catch (e) {
      error = e;
    }
  }
  if (last) return last;
  throw error;
}

async function readOnce(
  client: Chain,
  sender: Address,
  steps: readonly DeployStep[],
): Promise<Progress> {
  const block = await client.getBlockNumber({ cacheTime: 0 });
  const mined = await client.getTransactionCount({ address: sender, blockNumber: block });
  const pending = await client.getTransactionCount({ address: sender, blockTag: "pending" });
  const sent = Math.min(mined, steps.length);
  for (const [i, step] of steps.slice(0, sent).entries()) {
    if (await isThere(client, step, block)) continue;
    // Something used this nonce. Only its own transaction can say that the step failed.
    try {
      const { hash } = await findTransaction(client, sender, i, block);
      const [tx, receipt] = await Promise.all([
        client.getTransaction({ hash }),
        client.getTransactionReceipt({ hash }),
      ]);
      const reason = wrongWith(step, tx, receipt);
      if (reason) return { state: "failed", step: i, reason };
    } catch {}
    return { state: "unclear", step: i };
  }
  if (pending > mined && sent < steps.length) return { state: "pending" };
  return { state: "sent", steps: sent, block };
}

async function isThere(
  client: Chain,
  { creates, call }: DeployStep,
  blockNumber: bigint,
): Promise<boolean> {
  if (creates)
    return ((await client.getCode({ address: creates.at, blockNumber })) ?? "0x") !== "0x";
  // A timelock that was never initialised answers with the largest number.
  const delay = await client.readContract({
    address: (call as { to: Address }).to,
    abi: TIMELOCK,
    functionName: "minDelay",
    blockNumber,
  });
  return delay !== maxUint256;
}

/** What the operator has to do next; null when this run may go on. */
export function nextAction(
  progress: Progress,
  steps: readonly DeployStep[],
  run: { goesOn: boolean; staking: boolean },
): string | null {
  if (progress.state === "pending")
    return "a transaction of this account is still waiting. Run the same command again when it is through";
  if (progress.state === "unclear")
    return (
      `the node does not show the result of transaction ${progress.step} (${steps[progress.step]?.key}) yet. ` +
      "Nothing is lost by that: wait a minute and run it again with --continue. If it stays so, use another RPC"
    );
  if (progress.state === "failed") {
    const what = `transaction ${progress.step} (${steps[progress.step]?.key}) ${progress.reason}.`;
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

// --------------------------------------------------------------------------------------------- what the chain has of us

/**
 * The transactions of these steps, each compared with what this build and this manifest would send: the same input to the
 * byte, so the same code and the same constructor values, also those that no getter shows. A difference throws.
 */
export async function findTransactions(
  client: Chain,
  sender: Address,
  steps: readonly DeployStep[],
  inputs: readonly Hex[],
  head: bigint,
): Promise<Found[]> {
  const found: Found[] = [];
  let after: bigint | undefined;
  for (const [nonce, step] of steps.entries()) {
    const { hash, block } = await findTransaction(client, sender, nonce, head, after);
    after = block > 0n ? block - 1n : 0n;
    const [tx, receipt] = await Promise.all([
      client.getTransaction({ hash }),
      client.getTransactionReceipt({ hash }),
    ]);
    const reason = wrongWith(step, tx, receipt);
    if (reason) throw new Error(`${step.key}: transaction ${hash} ${reason}`);
    const want = inputs[nonce]?.toLowerCase();
    if (tx.input.toLowerCase() !== want)
      throw new Error(
        `${step.key}: transaction ${hash} was sent with other code or other values than this build and manifest give`,
      );
    found.push({ hash, block, input: tx.input });
  }
  return found;
}

/**
 * Refuses a node that answers with an error when it is asked for a transaction that it does not know. Forge and cast ask exactly
 * that while they wait for one, and take the error for a failure: the broadcast would stop after each transaction. A public node
 * of Base did so on 2026-12-26, with "Archive requests require a personal token".
 */
export async function checkWaiting(client: Pick<PublicClient, "getTransactionReceipt">) {
  const hash = keccak256(toHex(crypto.getRandomValues(new Uint8Array(32))));
  try {
    await client.getTransactionReceipt({ hash });
  } catch (e) {
    if (e instanceof TransactionReceiptNotFoundError) return;
  }
  throw new Error(
    "the RPC gives an error for a transaction that it does not know yet, and the signing tool would stop at each one: use another RPC to send. Nothing was sent",
  );
}

/** Refuses a node without the state of past blocks: a finished deploy could not be recorded with it. */
export async function checkHistory(client: History, sender: Address): Promise<void> {
  const head = await client.getBlockNumber({ cacheTime: 0 });
  try {
    await client.getTransactionCount({
      address: sender,
      blockNumber: head > HISTORY_BLOCKS ? head - HISTORY_BLOCKS : 0n,
    });
  } catch {
    throw new Error(
      `the RPC does not answer for the state ${HISTORY_BLOCKS} blocks ago: use an archive node, or the deploy cannot be recorded`,
    );
  }
}
/** More than five hours on Base, which has five blocks a second: more than a deploy takes. */
const HISTORY_BLOCKS = 100_000n;
