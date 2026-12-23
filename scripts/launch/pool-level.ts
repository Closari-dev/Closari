// Does the pool need money? `bun run launch:pool [--manifest <path>]`, every evening after the last sweep. It is right at any
// other time as well.
//
// What counts is the pool's value, not its free cash: the keeper lists the next day right after the sweeps, and that moves
// the day's budgets out of the free cash without any loss.
import { housePoolAbi, marketFactoryAbi } from "@closari/core";
import type { ChainState } from "./batch.ts";
import type { ChainConfig } from "./chain-config.ts";
import { launchSessions } from "./input.ts";
import { type Open, openDeployment, readState, runCommand } from "./open.ts";
import { largest, poolNeeded } from "./pool.ts";
import { usdg } from "./words.ts";

const ONE = 1_000_000n;

/** What the pool has to be worth, with the settings of the chain. */
export type Needs = {
  /** To list the next day in full, also after a day that costs all it can. */
  afterWorstDay: bigint;
  /** To list the next day in full. */
  nextListing: bigint;
  /** To list any day at all. */
  least: bigint;
};
export function dayNeeds(config: ChainConfig): Needs {
  const stocks = config.assets.filter(({ asset }) => asset.listed).map(({ asset }) => asset);
  const [maxBudgetBps, maxReservedBps, exitFeeBps] = config.limits;
  const template = { strikeBps: [...config.strikeBps], edgeBps: [...config.edgeBps] };
  const { afterWorstDay, forLastStock, cost } = poolNeeded(template, stocks, {
    ...{ maxBudgetBps, maxReservedBps, exitFeeBps },
  });
  return {
    afterWorstDay: largest([afterWorstDay, forLastStock]),
    nextListing: forLastStock,
    least: afterWorstDay - cost,
  };
}

/**
 * One line: nothing to do, or how much to add. `opening` is the amount to fill up to.
 *
 * While traded markets are open, the pool's value counts each of them at its worst: the loss of that day is in it already. It
 * then only has to carry the next listing. Between the last sweep and the next trade nothing is counted ahead, and it has to
 * carry a day that costs all it can as well.
 */
export function poolAdvice(value: bigint, needs: Needs, opening: bigint, traded: boolean): string {
  const needed = traded ? needs.nextListing : needs.afterWorstDay;
  const worth = traded
    ? `the pool is worth ${usdg(value)} even if every open market goes against it`
    : `the pool is worth ${usdg(value)}`;
  if (value >= needed)
    return `nothing to do: ${worth}, and ${usdg(needed)} are enough${traded ? " for the next day" : ""}`;
  const target = traded ? needed : largest([opening, needed]);
  const missing = (target - value + ONE - 1n) / ONE;
  const closed = value < needs.least ? `NO DAY CAN BE LISTED below ${usdg(needs.least)}. ` : "";
  const why = traded
    ? "it takes to list the next day"
    : "with which it goes on after a day that costs all it can";
  return (
    `${closed}Top up ${missing.toLocaleString("en-US")} USDG: ${worth}, less than the ${usdg(needed)} ${why}. ` +
    `bun run launch:batch --top-up ${missing}`
  );
}

/** The pool, the bounties and the listing, for a person. The last line says what to do. */
export async function poolLines(open: Open, state: ChainState): Promise<string[]> {
  const { client, deployment, block: blockNumber, manifest } = open;
  const { pool, bountyFund, config } = state;
  if (!config) throw new Error("the settings were not read");
  const at = { address: deployment.addresses.pool, abi: housePoolAbi, blockNumber } as const;
  const { timestamp } = await client.getBlock({ blockNumber });
  const factory = { address: deployment.addresses.factory, abi: marketFactoryAbi } as const;
  const ahead = launchSessions(manifest).filter((s) => s.openTs > timestamp);
  const days = Object.entries(manifest.assets).flatMap(([ticker, { token }]) =>
    ahead.map(({ dayId, iso }) => ({ ticker, token, dayId, iso })),
  );
  const skips = await Promise.all(
    days.map(({ token, dayId }) =>
      client.readContract({
        ...{ ...factory, functionName: "isSkipped", blockNumber },
        args: [token, dayId],
      }),
    ),
  );
  const skipped = days.filter((_, i) => skips[i]).map(({ ticker, iso }) => `${ticker} ${iso}`);
  const [traded, paused] = await Promise.all([
    client.readContract({ ...at, functionName: "tradedLiveMarkets" }),
    client.readContract({ ...factory, functionName: "listingPaused", blockNumber }),
  ]);
  return [
    `pool's value    ${usdg(pool.navInstant)}: ${usdg(pool.freeCash)} are free, ${usdg(pool.reserved)} are in open markets`,
    ...(pool.unbooked > 0n
      ? [
          `not counted     ${usdg(pool.unbooked)} came by a plain transfer: bun run launch:batch --book`,
        ]
      : []),
    `bounty fund     ${usdg(bountyFund)}`,
    `listing         ${paused ? "is PAUSED" : "is open"}`,
    `days left out   ${skipped.join(", ") || "none"}`,
    ...(traded > 0n
      ? [`now             ${traded} markets are trading, and the value counts each at its worst`]
      : []),
    poolAdvice(
      ...([pool.navInstant, dayNeeds(config), BigInt(manifest.pool.openingAmount)] as const),
      traded > 0n,
    ),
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
