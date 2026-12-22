// What Solidity takes from the launch manifest (plan L4). The deploy scripts and their checks read
// contracts/launch/input.json, which this module writes; contracts/script/LaunchInput.sol is its reader. The file is
// git-ignored, like the manifest it comes from.
//
// Usage: bun run launch:input [manifest]
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Address, getAddress, type Hex, zeroAddress } from "viem";
import pinnedAssets from "../../contracts/config/assets.4663.json";
import chain from "../../contracts/config/chain.4663.json";
import scanned from "../../contracts/deployments/4663-assets.json";
import { type Complete, completeManifest, type LaunchManifest, loadManifest } from "./manifest.ts";

export const INPUT_PATH = join(import.meta.dir, "../../contracts/launch/input.json");

export type CompleteManifest = Complete<LaunchManifest>;
type Pinned = { address: Address; codeHash: Hex };
const pinned = ({ address, codeHash }: { address: string; codeHash: string }): Pinned => ({
  address: getAddress(address),
  codeHash: codeHash as Hex,
});
/** The outside contracts of chain 4663 that a deploy builds on, with the hash of the code that must be there. */
export const PINNED = {
  usdg: pinned(chain.usdg),
  permit2: pinned(chain.permit2),
  beacon: pinned(chain.beacon),
  /** NVDA stands for all stock tokens: every genuine one has the same proxy code. */
  stockToken: pinned({
    address: pinnedAssets.assets.NVDA.token,
    codeHash: scanned.proxyCodehash,
  }),
  /** The Safe contracts, versions 1.3.0 and 1.4.1, that a multisig may be made of. */
  safe: chain.safe,
} as const;

/** The manifest at `path`, or at LAUNCH_MANIFEST, once nothing is missing for the launch day, and its file's sha256. */
export function readManifest(path = process.env.LAUNCH_MANIFEST): {
  manifest: CompleteManifest;
  hash: Hex;
} {
  if (!path) throw new Error("no launch manifest: give its path, or set LAUNCH_MANIFEST");
  const manifest = completeManifest(loadManifest(path), "canary");
  return { manifest, hash: `0x${createHash("sha256").update(readFileSync(path)).digest("hex")}` };
}

export function launchInput(m: CompleteManifest, manifestHash: Hex) {
  const multisigs = Object.entries(m.multisigs).flatMap(([role, v]) =>
    v ? [[role, v] as const] : [],
  );
  const assets = Object.entries(m.assets);
  return {
    manifestHash,
    deployer: m.deployer,
    stakingDeployer: m.clsr.stakingDeployer,
    timelock: {
      launchDelaySeconds: m.timelock.launchDelaySeconds,
      delaySeconds: m.timelock.delaySeconds,
    },
    multisigRoles: multisigs.map(([role]) => role),
    multisigs: Object.fromEntries(multisigs),
    clsr: {
      token: m.clsr.token ?? zeroAddress,
      symbol: m.clsr.symbol,
      holder: m.clsr.holder ?? zeroAddress,
    },
    pinned: PINNED,
    assets: {
      tickers: assets.map(([ticker]) => ticker),
      tokens: assets.map(([, a]) => a.token),
      clFeeds: assets.map(([, a]) => a.clFeed),
      tickPrice8: assets.map(([, a]) => a.tickPrice8),
    },
    signed: {
      poolBps: m.signoffs.feeSplit.poolBps,
      treasuryBps: m.signoffs.feeSplit.treasuryBps,
      bountyBps: m.signoffs.feeSplit.bountyBps,
      builderBps: m.signoffs.feeSplit.builderBps,
      haltSeconds: m.signoffs.halt.secondsBeforeClose,
    },
  };
}

export function writeInput(m: CompleteManifest, hash: Hex, path = INPUT_PATH): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(launchInput(m, hash), null, 2)}\n`);
}

if (import.meta.main) {
  try {
    const { manifest, hash } = readManifest(process.argv[2]);
    writeInput(manifest, hash);
    console.log(`wrote contracts/launch/input.json from the manifest with sha256 ${hash.slice(2)}`);
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
}
