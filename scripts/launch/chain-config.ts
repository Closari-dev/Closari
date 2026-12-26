// The settings that the contracts have now, to compare with the manifest: what a correction has to change, and what a day of
// markets needs from the pool.
import {
  clsrStakingAbi,
  exchangeCalendarAbi,
  housePoolAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
} from "@closari/core";
import { type Address, getAddress, isAddressEqual, type PublicClient } from "viem";
import type { Deployment } from "./deploy.ts";
import { type CompleteManifest, launchSessions } from "./input.ts";
import type { Addresses, Views } from "./predict.ts";

export type SessionTimes = { openTs: bigint; closeTs: bigint };
export type ChainAsset = {
  clFeed: Address;
  tickPrice8: number;
  tieBandBps: number;
  volBps: number;
  budgetAbove: bigint;
  budgetRange: bigint;
  listed: boolean;
};
export type ChainConfig = {
  /** Every day from ten before the manifest's earliest to ten after its last; a closed day has zeros. */
  sessions: ReadonlyMap<number, SessionTimes>;
  /** The chain's time when all this was read. */
  time: bigint;
  /** No day can be listed at all. */
  paused: boolean;
  /** A day has been listed: the launch is over, and listing is open or paused for other reasons than its steps. */
  hasListed: boolean;
  /** Of the days that differ from the manifest's: those that have markets, which locks them for good. */
  locked: ReadonlySet<number>;
  /** Of the days that differ: those that the guardian leaves out for every stock of the manifest. */
  leftOut: ReadonlySet<number>;
  /** Every stock that the manifest or the record of the deploy knows. `token` is its view, as the contracts have it. */
  assets: readonly { ticker: string; token: Address; asset: ChainAsset }[];
  strikeBps: readonly number[];
  edgeBps: readonly number[];
  fees: readonly [base: number, ramp: number];
  bounties: readonly [close: bigint, batch: bigint];
  listingBounty: bigint;
  limits: readonly [maxBudgetBps: number, maxReservedBps: number, exitFeeBps: number];
  /** Null while there is no staking contract. */
  tiers: readonly bigint[] | null;
};

/** The stocks of the manifest, by their views, then the other ones that the record of the deploy has a view for. */
export function knownStocks(
  m: Pick<CompleteManifest, "assets">,
  views: Views,
  former: Readonly<Record<string, readonly Address[]>> = {},
): [string, Address][] {
  const own = Object.entries(m.assets).map(([t, { token }]): [string, Address] => [t, token]);
  const replaced = Object.entries(former).flatMap(([ticker, old]) =>
    old.map((view): [string, Address] => [`${ticker} (former view)`, view]),
  );
  const others = [...Object.entries(views), ...replaced].filter(
    ([, view]) => !own.some(([, mine]) => isAddressEqual(mine, view)),
  );
  return [...own, ...others.map(([t, view]): [string, Address] => [t, getAddress(view)])];
}

/** The days whose times on the chain are not the manifest's, with the manifest's. A day that is too many gets zeros. */
export function differingDays(
  m: CompleteManifest,
  sessions: ChainConfig["sessions"] | null,
): Map<number, SessionTimes> {
  const wanted = new Map<number, SessionTimes>(
    launchSessions(m).map((s) => [
      s.dayId,
      { openTs: BigInt(s.openTs), closeTs: BigInt(s.closeTs) },
    ]),
  );
  for (const day of sessions?.keys() ?? [])
    if (!wanted.has(day)) wanted.set(day, { openTs: 0n, closeTs: 0n });
  return new Map(
    [...wanted].filter(([day, { openTs, closeTs }]) => {
      const has = sessions?.get(day);
      return !(has && has.openTs === openTs && has.closeTs === closeTs);
    }),
  );
}

export async function readConfig(
  client: PublicClient,
  m: CompleteManifest,
  a: Addresses,
  { views, formerViews }: Pick<Deployment, "views" | "formerViews">,
  blockNumber: bigint,
  stakingIsLive: boolean,
): Promise<ChainConfig> {
  const days = launchSessions(m).map((s) => s.dayId);
  const [from, to] = [(days[0] ?? 0) - 10, (days.at(-1) ?? 0) + 10];
  const window = Array.from({ length: to - from }, (_, i) => from + i);
  const factory = { address: a.factory, abi: marketFactoryAbi, blockNumber } as const;
  const [
    { timestamp: time },
    paused,
    times,
    assets,
    template,
    fees,
    listingBounty,
    bounties,
    limits,
    tiers,
  ] = await Promise.all([
    client.getBlock({ blockNumber }),
    client.readContract({ ...factory, functionName: "listingPaused" }),
    Promise.all(
      window.map((day) =>
        client.readContract({
          ...{ address: a.calendar, abi: exchangeCalendarAbi, blockNumber },
          functionName: "session",
          args: [day],
        }),
      ),
    ),
    Promise.all(
      knownStocks(m, views, formerViews).map(async ([ticker, token]) => ({
        ticker,
        token,
        asset: await client.readContract({
          ...{ address: a.allowList, abi: stockTokenAllowListAbi, blockNumber },
          functionName: "asset",
          args: [token],
        }),
      })),
    ),
    client.readContract({ ...factory, functionName: "template" }),
    client.readContract({ ...factory, functionName: "fees" }),
    client.readContract({ ...factory, functionName: "listingBounty" }),
    client.readContract({
      ...{ address: a.oracle, abi: settlementOracleAbi, blockNumber },
      functionName: "bounties",
    }),
    client.readContract({
      ...{ address: a.pool, abi: housePoolAbi, blockNumber },
      functionName: "limits",
    }),
    stakingIsLive
      ? client.readContract({
          ...{ address: a.staking, abi: clsrStakingAbi, blockNumber },
          functionName: "tiers",
        })
      : null,
  ]);
  // A few days are enough: the first ones that could be listed, and the last ones up to now.
  const listable = launchSessions(m)
    .filter((s) => BigInt(s.openTs) <= time + 4n * 86_400n)
    .map((s) => s.dayId);
  const looked = [...new Set([...listable.slice(0, 5), ...listable.slice(-5)])];
  const hasDays = await Promise.all(
    looked.map((day) =>
      client.readContract({ ...factory, functionName: "hasMarkets", args: [day] }),
    ),
  );
  const hasListed = hasDays.some(Boolean);
  const sessions = new Map(window.map((day, i) => [day, times[i] as SessionTimes]));
  const [locked, leftOut] = [new Set<number>(), new Set<number>()];
  await Promise.all(
    [...differingDays(m, sessions).keys()].map(async (day) => {
      const [hasMarkets, ...skips] = await Promise.all([
        client.readContract({ ...factory, functionName: "hasMarkets", args: [day] }),
        ...Object.values(m.assets).map(({ token }) =>
          client.readContract({ ...factory, functionName: "isSkipped", args: [token, day] }),
        ),
      ]);
      if (hasMarkets) locked.add(day);
      if (skips.every(Boolean)) leftOut.add(day);
    }),
  );
  return {
    ...{ sessions, time, paused, hasListed, locked, leftOut },
    ...{ assets, fees, listingBounty, bounties, limits, tiers },
    strikeBps: template[0],
    edgeBps: template[1],
  };
}
