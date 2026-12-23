// The deployment that a manifest describes, opened for the tools that come after the deploy, and what they read from it.
import { existsSync } from "node:fs";
import { relative } from "node:path";
import { feeRouterAbi, housePoolAbi, iUSDGAbi, safeErrorText, timelock } from "@closari/core";
import { createPublicClient, type Hex, http, type PublicClient } from "viem";
import type { ChainState } from "./batch.ts";
import { readConfig } from "./chain-config.ts";
import { type Deployment, isAnvil, readDeployment } from "./deploy.ts";
import { DEPLOYED_PATH, LOCAL_DEPLOYED_PATH } from "./files.ts";
import type { Mode } from "./forge.ts";
import { type CompleteManifest, PINNED, readManifest, writeInput } from "./input.ts";
import { depositorOf } from "./manifest.ts";
import { CONTRACTS_DIR, predict, samePrediction } from "./predict.ts";

export type Open = {
  manifest: CompleteManifest;
  hash: Hex;
  client: PublicClient;
  url: string;
  mode: Mode;
  deployment: Deployment;
  recordPath: string;
  /** The record's path under contracts/, where forge may read it. */
  recordFile: string;
  /** The block that every read names. */
  block: bigint;
};

/** Reads the manifest and the record of its deploy, and writes launch/input.json for the checks in Solidity. */
export async function openDeployment(
  path: string | undefined,
  print: (line: string) => void = () => {},
): Promise<Open> {
  const { manifest, hash } = readManifest(path);
  const url = process.env[manifest.chain.rpcEnv];
  if (!url) throw new Error(`${manifest.chain.rpcEnv} is not set`);
  const client = createPublicClient({ transport: http(url, { batch: { batchSize: 50 } }) });
  const chainId = await client.getChainId();
  if (chainId !== 4663) throw new Error(`the RPC is of chain ${chainId}, not 4663`);
  const mode: Mode = (await isAnvil(client)) ? "local" : "live";
  const recordPath = mode === "local" ? LOCAL_DEPLOYED_PATH : DEPLOYED_PATH;
  if (!existsSync(recordPath)) throw new Error(`${recordPath} is missing: nothing is deployed yet`);
  const deployment = readDeployment(recordPath);
  if (!samePrediction(deployment, predict(manifest.deployer, manifest.clsr.stakingDeployer)))
    throw new Error(`${recordPath} is the record of another deploy than this manifest's`);
  if (deployment.manifestHash !== hash)
    print(
      "NOTICE: the manifest was changed after the deploy. What follows compares the chain with the changed one.",
    );
  writeInput(manifest, hash);
  const block = await client.getBlockNumber({ cacheTime: 0 });
  const recordFile = relative(CONTRACTS_DIR, recordPath).replaceAll("\\", "/");
  return { manifest, hash, client, url, mode, deployment, recordPath, recordFile, block };
}

/** The timelock, the money and, unless a step has to work whatever they are, the settings. */
export async function readState(
  { client, manifest, deployment: { addresses: a }, block: blockNumber }: Open,
  withConfig: boolean,
): Promise<ChainState> {
  const code = await client.getCode({ address: a.staking, blockNumber });
  const stakingIsLive = (code ?? "0x") !== "0x";
  const pool = { address: a.pool, abi: housePoolAbi, blockNumber } as const;
  const [
    delay,
    bountyFund,
    supply,
    navDeposit,
    navInstant,
    freeCash,
    reserved,
    owed,
    queued,
    shares,
    balance,
  ] = await Promise.all([
    client.readContract({
      ...{ address: a.timelock, abi: timelock.timelockAbi, blockNumber },
      functionName: "minDelay",
    }),
    client.readContract({
      ...{ address: a.router, abi: feeRouterAbi, blockNumber },
      functionName: "bountyFund",
    }),
    client.readContract({ ...pool, functionName: "totalSupply" }),
    client.readContract({ ...pool, functionName: "navDeposit" }),
    client.readContract({ ...pool, functionName: "navInstant" }),
    client.readContract({ ...pool, functionName: "freeCash" }),
    client.readContract({ ...pool, functionName: "reserved" }),
    client.readContract({ ...pool, functionName: "owedTotal" }),
    client.readContract({ ...pool, functionName: "queuedAssetsEstimate" }),
    client.readContract({ ...pool, functionName: "balanceOf", args: [depositorOf(manifest)] }),
    client.readContract({
      ...{ address: PINNED.usdg.address, abi: iUSDGAbi, blockNumber },
      functionName: "balanceOf",
      args: [a.pool],
    }),
  ]);
  const unbooked = balance - freeCash - owed;
  return {
    ...{ block: blockNumber, delay, stakingIsLive, bountyFund },
    pool: { supply, navDeposit, navInstant, freeCash, reserved, unbooked, shares, queued },
    config: withConfig ? await readConfig(client, manifest, a, blockNumber, stakingIsLive) : null,
  };
}

/** Runs a command and prints what went wrong, never with the RPC URL. */
export async function runCommand(command: () => Promise<boolean | undefined>): Promise<void> {
  try {
    process.exitCode = (await command()) === false ? 1 : 0;
  } catch (e) {
    // viem's own message carries the URL; the errors of this repository have no short message.
    const fromChain = typeof e === "object" && e !== null && "shortMessage" in e;
    console.error(fromChain ? safeErrorText(e) : (e as Error).message);
    process.exitCode = 1;
  }
}
