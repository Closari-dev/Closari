// Writes the file with which a multisig does the next step of the launch: `bun run launch:batch`, see BATCH_USAGE. It reads
// the chain, tries the calls on a copy of it, and says what they do. It sends nothing: the signers open the file in Safe's
// Transaction Builder, look at it and sign.
import { join } from "node:path";
import {
  housePoolAbi,
  iUSDGAbi,
  lMSRMarketAbi,
  marketFactoryAbi,
  safeErrorText,
  stockTokenAllowListAbi,
  timelock,
} from "@closari/core";
import { type Address, formatUnits, isAddressEqual, type PublicClient } from "viem";
import {
  BATCH_USAGE,
  type Batch,
  budgetOf,
  buildBatch,
  builderFile,
  type ChainState,
  type Kind,
  parseBatchArgs,
  TEST_DEPOSIT,
  type Transaction,
} from "./batch.ts";
import type { Deployment } from "./deploy.ts";
import { forgeTest } from "./forge.ts";
import { PINNED } from "./input.ts";
import { type Open, openDeployment } from "./open.ts";
import { pendingLine, pendingProposals } from "./post-config.ts";
import { CONTRACTS_DIR, writeJson } from "./predict.ts";
import { type VoidMarket, voidProblem, voidSteps } from "./void.ts";

/** Under contracts/. A rehearsal's files have a folder of their own, so that nobody signs one of them. */
const folderOf = (mode: Open["mode"]) => (mode === "local" ? "launch/local" : "launch");

async function readState(
  client: PublicClient,
  { addresses }: Deployment,
  blockNumber: bigint,
): Promise<ChainState> {
  const pool = { address: addresses.pool, abi: housePoolAbi, blockNumber } as const;
  const [delay, code, supply, navDeposit, navInstant, freeCash, owed, balance] = await Promise.all([
    client.readContract({
      address: addresses.timelock,
      abi: timelock.timelockAbi,
      functionName: "minDelay",
      blockNumber,
    }),
    client.getCode({ address: addresses.staking, blockNumber }),
    client.readContract({ ...pool, functionName: "totalSupply" }),
    client.readContract({ ...pool, functionName: "navDeposit" }),
    client.readContract({ ...pool, functionName: "navInstant" }),
    client.readContract({ ...pool, functionName: "freeCash" }),
    client.readContract({ ...pool, functionName: "owedTotal" }),
    client.readContract({
      address: PINNED.usdg.address,
      abi: iUSDGAbi,
      functionName: "balanceOf",
      args: [addresses.pool],
      blockNumber,
    }),
  ]);
  const stakingIsLive = (code ?? "0x") !== "0x";
  const unbooked = balance - freeCash - owed;
  return { delay, stakingIsLive, pool: { supply, navDeposit, navInstant, freeCash, unbooked } };
}

/** What speaks against this step now; null when nothing does. */
export function outOfOrder(
  kind: Kind,
  chain: Pick<ChainState, "delay" | "pool">,
  pending: readonly { id: string }[],
): string | null {
  if (kind.name === "pause" || kind.name === "void") return null; // always possible
  const isSetUp = chain.delay > 0n;
  if (kind.name === "setup")
    return isSetUp
      ? "the setup has run already: the timelock has its delay"
      : pending.length
        ? "a proposal is pending, and without a delay anybody can execute it now: cancel it before the setup"
        : null;
  if (!isSetUp) return "the setup comes before this: without a delay the timelock protects nothing";
  if (pending.length && ["final-delay", "budgets", "tiers"].includes(kind.name))
    return "a proposal is pending: execute it or cancel it before the next one";
  if (kind.name === "test-deposit" && chain.pool.supply > 0n)
    return "the pool has shares already: the opening deposit is done";
  if ((kind.name === "fund" || kind.name === "top-up") && chain.pool.supply === 0n)
    return "make the test deposit, look at the shares and take a part of it back before the rest goes in";
  if (kind.name === "fund" && chain.pool.supply === TEST_DEPOSIT)
    return "take a part of the test deposit back before the rest goes in: that shows the way out works";
  return null;
}

/** Each market of a void as the chain has it, and the chain's time. A market that cannot be voided stops the command. */
async function readMarkets(
  { client, manifest, deployment, block: blockNumber }: Open,
  addresses: readonly Address[],
): Promise<{ markets: VoidMarket[]; now: bigint }> {
  const { timestamp: now } = await client.getBlock({ blockNumber });
  const tickers = Object.entries(manifest.assets);
  const markets = await Promise.all(
    addresses.map(async (address) => {
      const isOurs = await client.readContract({
        address: deployment.addresses.factory,
        abi: marketFactoryAbi,
        functionName: "isMarket",
        args: [address],
        blockNumber,
      });
      if (!isOurs) return null;
      const market = { address, abi: lMSRMarketAbi, blockNumber } as const;
      const [{ token, dayId, haltTs }, state] = await Promise.all([
        client.readContract({ ...market, functionName: "config" }),
        client.readContract({ ...market, functionName: "state" }),
      ]);
      const ticker = tickers.find(([, asset]) => isAddressEqual(asset.token, token))?.[0] ?? token;
      return { address, ticker, dayId, haltTs, isOpen: state === 0 };
    }),
  );
  const problems = markets
    .map((market, i) => voidProblem(market, addresses[i] as Address, now))
    .filter((problem) => problem !== null);
  if (problems.length) throw new Error(problems.join("\n"));
  return { markets: markets as VoidMarket[], now };
}

/** What the checks must find once the batch has run: the phase the chain is in, moved on by the batch. */
async function phaseAfter(
  kind: Kind,
  { manifest: m, client, deployment, block }: Open,
  delay: bigint,
) {
  let raised = kind.name === "budgets";
  for (const [ticker, { token }] of Object.entries(m.assets)) {
    const { budgetAbove } = await client.readContract({
      address: deployment.addresses.allowList,
      abi: stockTokenAllowListAbi,
      functionName: "asset",
      args: [token],
      blockNumber: block,
    });
    const [canary, launch] = [budgetOf(m, ticker, "canary"), budgetOf(m, ticker, "launch")];
    if (launch !== canary && budgetAbove === launch) raised = true;
  }
  const final = kind.name === "final-delay" || delay === BigInt(m.timelock.delaySeconds);
  return {
    LAUNCH_BUDGETS: raised ? "launch" : "canary",
    LAUNCH_DELAY: final ? "final" : "launch",
  };
}

export async function makeBatch(
  kind: Kind,
  path: string | undefined,
  print: (line: string) => void,
  now = Date.now(),
): Promise<{ batch: Batch; files: string[] }> {
  const open = await openDeployment(path);
  const { manifest, hash, client, deployment, block, url, recordFile } = open;
  const folder = folderOf(open.mode);
  const chain = await readState(client, deployment, block);
  const { timelock: at } = deployment.addresses;
  const pending = await pendingProposals(client, at, BigInt(deployment.block), block);
  for (const p of pending) print(pendingLine(p));
  const problem = outOfOrder(kind, chain, pending);
  if (problem) throw new Error(problem);
  const voided = kind.name === "void" ? await readMarkets(open, kind.markets) : null;
  const batch = buildBatch(kind, manifest, deployment.addresses, hash, chain);

  // The same calls from the same account on a copy of the chain, and then every check on the result.
  const rehearsal = `${folder}/rehearsal.json`;
  const columns = (list: Transaction[]) => [list.map((t) => t.to), list.map((t) => t.data)];
  const [to, data] = columns(batch.transactions);
  const [laterTo, laterData] = columns(batch.later);
  writeJson(join(CONTRACTS_DIR, rehearsal), {
    ...{ sender: batch.from.address, to, data, wait: String(batch.wait), laterTo, laterData },
  });
  const env = { ...(await phaseAfter(kind, open, chain.delay)), LAUNCH_REHEARSAL: rehearsal };
  // The guardian can always stop the listing or a market, also when a value is wrong: only the call itself is tried.
  const only = kind.name === "pause" || kind.name === "void" ? "test_showsThePool" : undefined;
  if (!(await forgeTest("test/fork/PostConfig.t.sol", recordFile, url, env, print, only)))
    throw new Error("the batch fails on a copy of the chain, so no file was written: see above");

  const files: string[] = [];
  const write = (suffix: string, words: string[], transactions: Transaction[]) => {
    const file = `${folder}/${batch.name}${suffix}.json`;
    const title = `${batch.name}${suffix.replace("-", " ")}`;
    writeJson(
      join(CONTRACTS_DIR, file),
      builderFile(title, words, batch.from.address, transactions, now),
    );
    files.push(`contracts/${file}`);
  };
  write("", batch.words, batch.transactions);
  if (batch.later.length) write("-execute", ["Executes the proposal."], batch.later);

  print("");
  print(`This batch, tried on a copy of the chain at block ${block}:`);
  for (const [i, words] of batch.words.entries()) print(`  ${i + 1}. ${words}`);
  print(`signed by       the ${batch.from.role} multisig, ${batch.from.address}`);
  print(`file            ${files[0]}`);
  if (batch.id) print(`proposal        ${batch.id}`);
  if (batch.later.length) {
    const earliest = new Date(now + Number(batch.wait) * 1_000).toISOString();
    print(
      `then            ${files[1]}, sent by anybody ${timelock.duration(batch.wait)} after the proposal`,
    );
    print(`                (signed now, that is ${earliest})`);
  }
  if (kind.name === "setup")
    print("If it fails when it is signed, nothing is left behind: make a new file and sign that.");
  if (voided && kind.name === "void") {
    print("");
    for (const line of voidSteps(voided.markets, kind.reason, voided.now)) print(line);
  }
  if (["test-deposit", "fund", "top-up", "book", "resume"].includes(kind.name))
    print(`the pool has    ${formatUnits(chain.pool.freeCash, 6)} USDG of free cash now`);
  if (["test-deposit", "fund", "top-up"].includes(kind.name))
    print(
      "Never send USDG to the pool with a plain transfer: only a deposit counts. If it happened: a deposit, then --book.",
    );
  return { batch, files };
}

if (import.meta.main) {
  const parsed = parseBatchArgs(process.argv.slice(2));
  if (typeof parsed === "string") {
    console.error(`${parsed}\n${BATCH_USAGE}`);
    process.exitCode = 2;
  } else {
    try {
      await makeBatch(parsed.kind, parsed.manifest, console.log);
    } catch (e) {
      const fromChain = typeof e === "object" && e !== null && "shortMessage" in e;
      console.error(fromChain ? safeErrorText(e) : (e as Error).message);
      process.exitCode = 1;
    }
  }
}
