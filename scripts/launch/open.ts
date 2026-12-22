// The deployment that a manifest describes, opened for the tools that come after the deploy.
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { createPublicClient, type Hex, http, type PublicClient } from "viem";
import {
  DEPLOYED_PATH,
  type Deployment,
  isAnvil,
  LOCAL_DEPLOYED_PATH,
  readDeployment,
} from "./deploy.ts";
import type { Mode } from "./forge.ts";
import { type CompleteManifest, readManifest, writeInput } from "./input.ts";
import { CONTRACTS_DIR, predict, samePrediction } from "./predict.ts";

export type Open = {
  manifest: CompleteManifest;
  hash: Hex;
  client: PublicClient;
  url: string;
  mode: Mode;
  deployment: Deployment;
  /** The record's path under contracts/, where forge may read it. */
  recordFile: string;
  /** The block that every read names. */
  block: bigint;
};

/** Reads the manifest and the record of its deploy, and writes launch/input.json for the checks in Solidity. */
export async function openDeployment(path: string | undefined): Promise<Open> {
  const { manifest, hash } = readManifest(path);
  const url = process.env[manifest.chain.rpcEnv];
  if (!url) throw new Error(`${manifest.chain.rpcEnv} is not set`);
  const client = createPublicClient({ transport: http(url) });
  const chainId = await client.getChainId();
  if (chainId !== 4663) throw new Error(`the RPC is of chain ${chainId}, not 4663`);
  const mode: Mode = (await isAnvil(client)) ? "local" : "live";
  const record = mode === "local" ? LOCAL_DEPLOYED_PATH : DEPLOYED_PATH;
  if (!existsSync(record)) throw new Error(`${record} is missing: nothing is deployed yet`);
  const deployment = readDeployment(record);
  if (!samePrediction(deployment, predict(manifest.deployer, manifest.clsr.stakingDeployer)))
    throw new Error(`${record} is the record of another deploy than this manifest's`);
  writeInput(manifest, hash);
  const block = await client.getBlockNumber({ cacheTime: 0 });
  const recordFile = relative(CONTRACTS_DIR, join(record)).replaceAll("\\", "/");
  return { manifest, hash, client, url, mode, deployment, recordFile, block };
}
