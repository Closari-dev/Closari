// The settings that the contracts have now, to compare with the manifest: what a correction has to change, and what a day of
// markets needs from the pool.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  clsrStakingAbi,
  exchangeCalendarAbi,
  housePoolAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
} from "@closari/core";
import { type Address, getAddress, isAddressEqual, type PublicClient } from "viem";
import { type CompleteManifest, launchSessions } from "./input.ts";
import { type Addresses, CONTRACTS_DIR } from "./predict.ts";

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
  /** Every stock token that the manifest or the repository knows. */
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

/** The stock tokens of the manifest, then the other ones that the repository knows. */
export function knownStocks(m: Pick<CompleteManifest, "assets">): [string, Address][] {
  const own = Object.entries(m.assets).map(([t, { token }]): [string, Address] => [t, token]);
  const file = join(CONTRACTS_DIR, "deployments/4663-assets.json");
  const { tokens } = JSON.parse(readFileSync(file, "utf8")) as { tokens: Record<string, Address> };
  const others = Object.entries(tokens).filter(
    ([, token]) => !own.some(([, mine]) => isAddressEqual(mine, token)),
  );
  return [...own, ...others.map(([t, token]): [string, Address] => [t, getAddress(token)])];
}

export async function readConfig(
  client: PublicClient,
  m: CompleteManifest,
  a: Addresses,
  blockNumber: bigint,
  stakingIsLive: boolean,
): Promise<ChainConfig> {
  const days = launchSessions(m).map((s) => s.dayId);
  const [from, to] = [(days[0] ?? 0) - 10, (days.at(-1) ?? 0) + 10];
  const window = Array.from({ length: to - from }, (_, i) => from + i);
  const factory = { address: a.factory, abi: marketFactoryAbi, blockNumber } as const;
  const [sessions, assets, template, fees, listingBounty, bounties, limits, tiers] =
    await Promise.all([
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
        knownStocks(m).map(async ([ticker, token]) => ({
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
  return {
    sessions: new Map(window.map((day, i) => [day, sessions[i] as SessionTimes])),
    ...{ assets, fees, listingBounty, bounties, limits, tiers },
    strikeBps: template[0],
    edgeBps: template[1],
  };
}
