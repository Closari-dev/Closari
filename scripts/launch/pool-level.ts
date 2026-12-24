// Does the pool need money? `bun run launch:pool [--manifest <path>]`, at any time of the day.
//
// What counts is the free cash and the budgets in open markets together. Listing a day moves its budgets from the one to the
// other, and trades touch neither, so the figure stands still from the last sweep of one evening to the next one. The free cash
// alone falls with every listing. The pool's own value (`navInstant`) falls with every trade, down to the day's worst case.
import { housePoolAbi, marketFactoryAbi } from "@closari/core";
import type { ChainState } from "./batch.ts";
import type { ChainConfig } from "./chain-config.ts";
import { type CapProposal, capIn, depositLines } from "./deposit-cap.ts";
import { launchSessions } from "./input.ts";
import { type Open, openDeployment, readState, runCommand } from "./open.ts";
import { largest, poolNeeded } from "./pool.ts";
import { operations, stillPending } from "./proposals.ts";
import { complain, say } from "./terminal.ts";
import { usdg } from "./words.ts";

const ONE = 1_000_000n;

/** What the pool has to hold, with the settings of the chain: to go on after a day that costs all it can, and to list any. */
export type Needs = { needed: bigint; least: bigint };
export function dayNeeds(config: ChainConfig): Needs {
  const stocks = config.assets.filter(({ asset }) => asset.listed).map(({ asset }) => asset);
  const [maxBudgetBps, maxReservedBps, exitFeeBps] = config.limits;
  const template = { strikeBps: [...config.strikeBps], edgeBps: [...config.edgeBps] };
  const { afterWorstDay, forLastStock, cost } = poolNeeded(template, stocks, {
    ...{ maxBudgetBps, maxReservedBps, exitFeeBps },
  });
  return { needed: largest([afterWorstDay, forLastStock]), least: afterWorstDay - cost };
}

export type Level = {
  freeCash: bigint;
  /** The budgets in open markets. */
  reserved: bigint;
  /** The pool's value if every open market goes against it. */
  worst: bigint;
  /** Traded markets wait for the end of their day, and the pool takes no deposit until their last sweep. */
  waits: boolean;
  /** What waits in the queue for withdrawals, anybody's. It is in the free cash and the budgets still. */
  queued: bigint;
  paused: boolean;
};
/** One line: nothing to do, or how much to add. `opening` is the amount to fill up to. */
export function poolAdvice(level: Level, { needed, least }: Needs, opening: bigint): string {
  const { freeCash, reserved, waits, queued, paused } = level;
  // What waits in the queue belongs to those who leave, and the pool cannot count on it.
  const [holds, worst] = [freeCash + reserved - queued, level.worst - queued];
  const besides = queued > 0n ? `, without the ${usdg(queued)} that wait in the queue` : "";
  if (queued > 0n && paused)
    return `money is on its way out: ${usdg(queued)} of it wait in the queue, and no new day is funded until they are paid`;
  if (waits) {
    // What these markets cost shows with their sweeps: an amount would be a guess now.
    const ready =
      worst < least
        ? ` Be ready to top up: if every open market goes against the pool, it holds ${usdg(worst)}, and no day can be listed below ${usdg(least)}.`
        : "";
    return `look again after tonight's last sweep: until then the pool takes no deposit.${ready}`;
  }
  if (holds >= needed)
    return `nothing to do: the pool holds ${usdg(holds)}${besides}, and ${usdg(needed)} are enough`;
  if (paused)
    return `listing is paused, so nothing is needed now. Before it goes on, the pool has to hold ${usdg(needed)}, and it holds ${usdg(holds)}`;
  const missing = (largest([opening, needed]) - holds + ONE - 1n) / ONE;
  const closed =
    reserved === 0n && holds < least ? `NO DAY CAN BE LISTED below ${usdg(least)}. ` : "";
  return (
    `${closed}Top up ${missing.toLocaleString("en-US")} USDG: the pool holds ${usdg(holds)}${besides}, less than the ` +
    `${usdg(needed)} with which it goes on after a day that costs all it can. bun run launch:batch --top-up ${missing}`
  );
}

/** "all 3 traded markets go", or "the traded market goes". */
export const tradedMarkets = (count: bigint): string =>
  count === 1n ? "the traded market goes" : `all ${count} traded markets go`;

/** The proposals that set the cap and that somebody can still execute; null when the RPC does not say. */
export async function capProposals(
  { client, deployment, block }: Open,
  print: (line: string) => void = () => {},
): Promise<CapProposal[] | null> {
  const { timelock: at, pool } = deployment.addresses;
  try {
    const { proposed } = await operations(client, at, BigInt(deployment.block), block, print);
    const setting = proposed.flatMap(({ id, executionData }) => {
      const cap = capIn(executionData, pool);
      return cap === null ? [] : [{ id, cap }];
    });
    const pending = await stillPending(client, at, setting, block);
    return pending.map(({ id, ready }) => ({
      ...{ id, ready },
      cap: setting.find((own) => own.id === id)?.cap ?? 0n,
    }));
  } catch {
    return null;
  }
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
  const [traded, freezeFrom, paused] = await Promise.all([
    client.readContract({ ...at, functionName: "tradedLiveMarkets" }),
    client.readContract({ ...at, functionName: "freezeFrom" }),
    client.readContract({ ...factory, functionName: "listingPaused", blockNumber }),
  ]);
  const { freeCash, reserved, queued, navInstant: worst } = pool;
  const waits = traded > 0n && timestamp >= freezeFrom;
  const level = { freeCash, reserved, worst, waits, queued, paused };
  return [
    `the pool holds  ${usdg(pool.freeCash + pool.reserved)}: ${usdg(pool.freeCash)} are free, ${usdg(pool.reserved)} are in open markets`,
    ...(traded > 0n
      ? [
          `at worst        ${usdg(pool.navInstant)} with the trades so far, if ${tradedMarkets(traded)} against it. More trades can lower it`,
        ]
      : []),
    ...(pool.queued > 0n
      ? [
          `on its way out  ${usdg(pool.queued)}: this money waits in the queue and is still counted above`,
        ]
      : []),
    ...(pool.unbooked > 0n
      ? [
          `not counted     ${usdg(pool.unbooked)} came by a plain transfer: ${
            pool.cap > 0n
              ? "bun run launch:batch --close-deposits FIRST, then --book. Until then whoever deposits takes a part of it"
              : "bun run launch:batch --book"
          }`,
        ]
      : []),
    `bounty fund     ${usdg(bountyFund)}`,
    `listing         ${paused ? "is PAUSED" : "is open"}`,
    `days left out   ${skipped.join(", ") || "none"}`,
    ...depositLines(pool, dayNeeds(config).needed, await capProposals(open)),
    poolAdvice(level, dayNeeds(config), BigInt(manifest.pool.openingAmount)),
  ];
}

if (import.meta.main) {
  const [option, path, ...rest] = process.argv.slice(2);
  if ((option && (option !== "--manifest" || !path)) || rest.length) {
    complain("usage: bun run launch:pool [--manifest <path>]");
    process.exitCode = 2;
  } else
    await runCommand(async () => {
      const open = await openDeployment(path, say);
      for (const line of await poolLines(open, await readState(open, true))) say(line);
      return true;
    });
}
