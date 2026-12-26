// The deployment that a manifest describes, opened for the tools that come after the deploy, and what they read from it.
import { existsSync } from "node:fs";
import { relative } from "node:path";
import { feeRouterAbi, housePoolAbi, iUSDGAbi, marketFactoryAbi, timelock } from "@closari/core";
import { createPublicClient, type Hex, type PublicClient } from "viem";
import type { ChainState } from "./batch.ts";
import { checkChain } from "./chain.ts";
import { readConfig } from "./chain-config.ts";
import { type Deployment, isAnvil, readDeployment } from "./deploy.ts";
import { asOfNow } from "./due.ts";
import { DEPLOYED_PATH, LOCAL_DEPLOYED_PATH } from "./files.ts";
import type { Mode } from "./forge.ts";
import { type CompleteManifest, PINNED, readManifest, writeInput } from "./input.ts";
import { depositorOf } from "./manifest.ts";
import { paced, patient } from "./pace.ts";
import { CONTRACTS_DIR, predict, sameAddresses, type Views } from "./predict.ts";
import { complain, errorText } from "./terminal.ts";

export type Open = {
  /**
   * The manifest as the contracts have it: the `token` of a stock is its VIEW, and `b20` is Coinbase's token. A stock whose view
   * is in no record yet is left out, and `tokens` has it still.
   */
  manifest: CompleteManifest;
  /** The same with Coinbase's tokens, as the checks in Solidity read it. */
  raw: CompleteManifest;
  /** Coinbase's token of every stock in the manifest, by ticker. */
  tokens: Views;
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

/** The manifest with the views in place of the tokens: what every call to our contracts takes. */
export const byViews = (m: CompleteManifest, views: Views): CompleteManifest => ({
  ...m,
  assets: Object.fromEntries(
    Object.entries(m.assets).flatMap(([ticker, asset]) => {
      const view = views[ticker];
      return view ? [[ticker, { ...asset, token: view, b20: asset.token }]] : [];
    }),
  ),
});

/** Reads the manifest and the record of its deploy, and writes launch/input.json for the checks in Solidity. */
export async function openDeployment(
  path: string | undefined,
  print: (line: string) => void = () => {},
): Promise<Open> {
  const { manifest: written, hash } = readManifest(path);
  const asked = process.env[written.chain.rpcEnv];
  if (!asked) throw new Error(`${written.chain.rpcEnv} is not set`);
  const url = paced(asked);
  const client = createPublicClient({
    transport: patient(url, { batch: { batchSize: 50 } }),
  }) as PublicClient;
  await checkChain(client);
  const mode: Mode = (await isAnvil(client)) ? "local" : "live";
  const recordPath = mode === "local" ? LOCAL_DEPLOYED_PATH : DEPLOYED_PATH;
  if (!existsSync(recordPath)) throw new Error(`${recordPath} is missing: nothing is deployed yet`);
  const deployment = readDeployment(recordPath);
  // The views are compared with the hub on the chain, by the steps that depend on them (stock-views.ts).
  if (!sameAddresses(deployment, predict(written.deployer, written.clsr.stakingDeployer)))
    throw new Error(`${recordPath} is the record of another deploy than this manifest's`);
  if (deployment.manifestHash !== hash)
    print(
      "NOTICE: the manifest was changed after the deploy. What follows compares the chain with the changed one.",
    );
  const block = await client.getBlockNumber({ cacheTime: 0 });
  const [{ timestamp }, [base]] = await Promise.all([
    client.getBlock({ blockNumber: block }),
    client.readContract({
      ...{ address: deployment.addresses.factory, abi: marketFactoryAbi, functionName: "fees" },
      blockNumber: block,
    }),
  ]);
  const raw = asOfNow(written, base, timestamp);
  writeInput(raw, hash);
  const manifest = byViews(raw, deployment.views);
  const tokens = Object.fromEntries(Object.entries(raw.assets).map(([t, { token }]) => [t, token]));
  for (const ticker of Object.keys(tokens).filter((t) => !(t in deployment.views)))
    print(
      `NOTICE: ${ticker} is new in the manifest and has no view yet, so it is left out here: bun run launch:views`,
    );
  const recordFile = relative(CONTRACTS_DIR, recordPath).replaceAll("\\", "/");
  return {
    ...{
      manifest,
      raw,
      tokens,
      hash,
      client,
      url,
      mode,
      deployment,
      recordPath,
      recordFile,
      block,
    },
  };
}

/** The timelock, the money and, unless a step has to work whatever they are, the settings. */
export async function readState(
  { client, manifest, deployment, block: blockNumber }: Open,
  withConfig: boolean,
): Promise<ChainState> {
  const a = deployment.addresses;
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
    cap,
    balance,
  ] = await Promise.all([
    client.readContract({
      ...{ address: a.timelock, abi: timelock.timelockAbi, blockNumber },
      functionName: "minDelay",
    }),
    client.readContract({
      ...{ address: a.router, abi: feeRouterAbi, blockNumber },
      // Without what is owed already and only waits to be fetched.
      functionName: "bountyBalance",
    }),
    client.readContract({ ...pool, functionName: "totalSupply" }),
    client.readContract({ ...pool, functionName: "navDeposit" }),
    client.readContract({ ...pool, functionName: "navInstant" }),
    client.readContract({ ...pool, functionName: "freeCash" }),
    client.readContract({ ...pool, functionName: "reserved" }),
    client.readContract({ ...pool, functionName: "owedTotal" }),
    client.readContract({ ...pool, functionName: "queuedAssetsEstimate" }),
    client.readContract({ ...pool, functionName: "balanceOf", args: [depositorOf(manifest)] }),
    client.readContract({ ...pool, functionName: "depositCap" }),
    client.readContract({
      ...{ address: PINNED.usdg.address, abi: iUSDGAbi, blockNumber },
      functionName: "balanceOf",
      args: [a.pool],
    }),
  ]);
  const unbooked = balance - freeCash - owed;
  return {
    ...{ block: blockNumber, delay, stakingIsLive, bountyFund },
    formerViews: deployment.formerViews,
    pool: { supply, navDeposit, navInstant, freeCash, reserved, unbooked, shares, queued, cap },
    config: withConfig
      ? await readConfig(client, manifest, a, deployment, blockNumber, stakingIsLive)
      : null,
  };
}

/** Runs a command and prints what went wrong, never with the RPC URL. */
export async function runCommand(command: () => Promise<boolean | undefined>): Promise<void> {
  try {
    process.exitCode = (await command()) === false ? 1 : 0;
  } catch (e) {
    complain(errorText(e));
    process.exitCode = 1;
  }
}
