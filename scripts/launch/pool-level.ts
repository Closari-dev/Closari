// Does the pool need money? `bun run launch:pool [--manifest <path>]`, every evening after the last sweep.
//
// What counts is the pool's value, not its free cash: the keeper lists the next day right after the sweeps, and that moves
// the day's budgets out of the free cash without any loss.
import { housePoolAbi, marketFactoryAbi } from "@closari/core";
import type { ChainState } from "./batch.ts";
import type { ChainConfig } from "./chain-config.ts";
import { type Open, openDeployment, readState, runCommand } from "./open.ts";
import { largest, poolNeeded } from "./pool.ts";
import { usdg } from "./words.ts";

const ONE = 1_000_000n;

/** What a day with the settings of the chain needs: to go on after the worst day, and to be listed at all. */
export function dayNeeds(config: ChainConfig): { needed: bigint; least: bigint } {
  const stocks = config.assets.filter(({ asset }) => asset.listed).map(({ asset }) => asset);
  const [maxBudgetBps, maxReservedBps, exitFeeBps] = config.limits;
  const template = { strikeBps: [...config.strikeBps], edgeBps: [...config.edgeBps] };
  const { afterWorstDay, forLastStock, cost } = poolNeeded(template, stocks, {
    ...{ maxBudgetBps, maxReservedBps, exitFeeBps },
  });
  return { needed: largest([afterWorstDay, forLastStock]), least: afterWorstDay - cost };
}

/** One line: nothing to do, or how much to add. `opening` is the amount to fill up to. */
export function poolAdvice(
  value: bigint,
  { needed, least }: { needed: bigint; least: bigint },
  opening: bigint,
): string {
  if (value >= needed)
    return `nothing to do: the pool is worth ${usdg(value)}, and ${usdg(needed)} are enough`;
  const missing = (largest([opening, needed]) - value + ONE - 1n) / ONE;
  const closed = value < least ? `NO DAY CAN BE LISTED below ${usdg(least)}. ` : "";
  return (
    `${closed}Top up ${missing.toLocaleString("en-US")} USDG: the pool is worth ${usdg(value)}, less than the ` +
    `${usdg(needed)} with which it goes on after a day that costs all it can. bun run launch:batch --top-up ${missing}`
  );
}

/** The pool, the bounties and the listing, for a person. The last line says what to do. */
export async function poolLines(open: Open, state: ChainState): Promise<string[]> {
  const { client, deployment, block: blockNumber, manifest } = open;
  const { pool, bountyFund, config } = state;
  if (!config) throw new Error("the settings were not read");
  const at = { address: deployment.addresses.pool, abi: housePoolAbi, blockNumber } as const;
  const [reserved, traded, paused] = await Promise.all([
    client.readContract({ ...at, functionName: "reserved" }),
    client.readContract({ ...at, functionName: "tradedLiveMarkets" }),
    client.readContract({
      ...{ address: deployment.addresses.factory, abi: marketFactoryAbi, blockNumber },
      functionName: "listingPaused",
    }),
  ]);
  return [
    `pool's value    ${usdg(pool.navInstant)}: ${usdg(pool.freeCash)} are free, ${usdg(reserved)} are in open markets`,
    ...(pool.unbooked > 0n
      ? [
          `not counted     ${usdg(pool.unbooked)} came by a plain transfer: bun run launch:batch --book`,
        ]
      : []),
    `bounty fund     ${usdg(bountyFund)}`,
    `listing         ${paused ? "is PAUSED" : "is open"}`,
    ...(traded > 0n
      ? [
          `now             ${traded} markets are trading, and the value counts each at its worst: look again after the last sweep`,
        ]
      : []),
    poolAdvice(pool.navInstant, dayNeeds(config), BigInt(manifest.pool.openingAmount)),
  ];
}

if (import.meta.main) {
  const [option, path, ...rest] = process.argv.slice(2);
  if ((option && (option !== "--manifest" || !path)) || rest.length) {
    console.error("usage: bun run launch:pool [--manifest <path>]");
    process.exitCode = 2;
  } else
    await runCommand(async () => {
      const open = await openDeployment(path, console.log);
      for (const line of await poolLines(open, await readState(open, true))) console.log(line);
      return true;
    });
}
