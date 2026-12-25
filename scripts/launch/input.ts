// What Solidity takes from the launch manifest (plan L4). The deploy scripts and their checks read
// contracts/launch/input.json, which this module writes; contracts/script/LaunchInput.sol is its reader. The file is
// git-ignored, like the manifest it comes from.
//
// Usage: bun run launch:input [manifest]
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { calendar } from "@closari/core";
import { type Address, getAddress, type Hex, zeroAddress } from "viem";
import chain from "../../contracts/config/chain.8453.json";
import {
  type Complete,
  completeManifest,
  depositorOf,
  type LaunchManifest,
  loadManifest,
} from "./manifest.ts";
import { complain, errorText, say } from "./terminal.ts";

export const INPUT_PATH = join(import.meta.dir, "../../contracts/launch/input.json");

export type CompleteManifest = Complete<LaunchManifest>;
type Pinned = { address: Address; codeHash: Hex };
const pinned = ({ address, codeHash }: { address: string; codeHash: string }): Pinned => ({
  address: getAddress(address),
  codeHash: codeHash as Hex,
});
/** The outside contracts of Base that a deploy builds on, with the hash of the code that must be there. */
export const PINNED = {
  /** USDC. The key is older than the coin, as the getter `USDG()` of the contracts is. */
  usdg: pinned(chain.usdg),
  permit2: pinned(chain.permit2),
  /** Coinbase's registry, which says whether a stock's price is paused. */
  oracleRegistry: pinned(chain.oracleRegistry),
  /** A part of the chain's software, without code: only its answers can be checked (outside.ts). */
  b20Factory: getAddress(chain.b20Factory),
  /** NVDAc stands for all stock tokens: each has the same single byte of code. It says nothing about who made one. */
  stockToken: pinned(chain.stockToken),
  /** The Safe contracts, versions 1.3.0, 1.4.1 and 1.5.0, that a multisig may be made of. */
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

/** The sessions that the setup sets: from the setup day to the end of the last quarter. */
export function launchSessions(m: CompleteManifest): calendar.Session[] {
  const { quarters } = m.calendar;
  const monthOf = (quarter: string) => 3 * Number(quarter.slice(5)) - 2;
  const [first = "", last = ""] = [quarters[0], quarters.at(-1)];
  const opening = `${first.slice(0, 4)}-${String(monthOf(first)).padStart(2, "0")}-01`;
  const end = new Date(Date.UTC(Number(last.slice(0, 4)), monthOf(last) + 2, 0));
  const { setupDate } = m.timelock;
  return calendar.sessionsBetween(
    setupDate > opening ? setupDate : opening,
    end.toISOString().slice(0, 10),
  );
}

/** What the setup batch configures, for the check that compares it with the chain (contracts/script/LaunchConfig.sol). */
function configOf(m: CompleteManifest) {
  const sessions = launchSessions(m);
  const assets = Object.values(m.assets);
  return {
    dayIds: sessions.map((s) => s.dayId),
    openTs: sessions.map((s) => s.openTs),
    closeTs: sessions.map((s) => s.closeTs),
    ...m.template,
    baseFeeBps: m.fees.launchPeriod.baseFeeBps,
    rampMaxBps: m.fees.rampMaxBps,
    closeBounty: m.bounties.close,
    batchBounty: m.bounties.batch,
    listingBounty: m.bounties.listing,
    tiers: m.clsr.token ? (m.staking.tiers ?? []) : [],
    ...m.pool.limits,
    tieBandBps: assets.map((a) => a.tieBandBps),
    volBps: assets.map((a) => a.volBps),
    // The manifest has one budget for every market of a stock.
    budgets: {
      canary: assets.map(() => m.canary.budgetAbove),
      launch: assets.map((a) => a.budgetAbove),
    },
  };
}

export function launchInput(m: CompleteManifest, manifestHash: Hex) {
  const assets = Object.entries(m.assets);
  return {
    manifestHash,
    deployer: m.deployer,
    stakingDeployer: m.clsr.stakingDeployer,
    timelock: {
      launchDelaySeconds: m.timelock.launchDelaySeconds,
      delaySeconds: m.timelock.delaySeconds,
    },
    multisigRoles: Object.keys(m.multisigs),
    multisigs: m.multisigs,
    depositor: depositorOf(m),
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
    config: configOf(m),
    signed: {
      poolBps: m.signoffs.feeSplit.poolBps,
      treasuryBps: m.signoffs.feeSplit.treasuryBps,
      bountyBps: m.signoffs.feeSplit.bountyBps,
      builderBps: m.signoffs.feeSplit.builderBps,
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
    say(`wrote contracts/launch/input.json from the manifest with sha256 ${hash.slice(2)}`);
  } catch (e) {
    complain(errorText(e));
    process.exitCode = 1;
  }
}
