import {
  clsrStakingAbi,
  housePoolAbi,
  isOurStaking,
  lMSRMarketAbi,
  marketFactoryAbi,
} from "@closari/core";
import type { Address, PublicClient } from "viem";

export type Contracts = {
  factory: Address;
  pool: Address;
  staking: Address;
  router: Address;
  oracle: Address;
  usdg: Address;
  /** The staked token; null while our contract is not at the staking address, which is so until $CLSR exists. */
  clsr: Address | null;
  permit2: Address | null;
  witnessTypeString: string | null;
};

/** A read that fails throws: only the chain's own answer that nothing is there means that there is no staking yet. */
async function stakedToken(reader: PublicClient, staking: Address): Promise<Address | null> {
  const code = await reader.getCode({ address: staking });
  // Somebody else's contract at that address is not Closari's staking.
  if (!isOurStaking(staking, code)) return null;
  return reader.readContract({ address: staking, abi: clsrStakingAbi, functionName: "token" });
}

export async function discover(reader: PublicClient, factory: Address): Promise<Contracts> {
  const read = (functionName: "pool" | "staking" | "router" | "oracle") =>
    reader.readContract({ address: factory, abi: marketFactoryAbi, functionName });
  const [pool, staking, router, oracle] = await Promise.all([
    read("pool"),
    read("staking"),
    read("router"),
    read("oracle"),
  ]);
  const [usdg, clsr] = await Promise.all([
    reader.readContract({ address: pool, abi: housePoolAbi, functionName: "USDG" }),
    stakedToken(reader, staking),
  ]);
  return {
    factory,
    pool,
    staking,
    router,
    oracle,
    usdg,
    clsr,
    permit2: null,
    witnessTypeString: null,
  };
}

export async function withMarketFacts(
  reader: PublicClient,
  c: Contracts,
  market: Address,
): Promise<Contracts> {
  const [permit2, witnessTypeString] = await Promise.all([
    reader.readContract({ address: market, abi: lMSRMarketAbi, functionName: "PERMIT2" }),
    reader.readContract({
      address: market,
      abi: lMSRMarketAbi,
      functionName: "WITNESS_TYPE_STRING",
    }),
  ]);
  return { ...c, permit2, witnessTypeString };
}

export function createMarketCheck(
  reader: PublicClient,
  factory: Address,
): (market: Address) => Promise<boolean> {
  const cache = new Map<string, Promise<boolean>>();
  return (market) => {
    const key = market.toLowerCase();
    let hit = cache.get(key);
    if (!hit) {
      const p: Promise<boolean> = reader.readContract({
        address: factory,
        abi: marketFactoryAbi,
        functionName: "isMarket",
        args: [market],
      });
      p.catch(() => {
        if (cache.get(key) === p) cache.delete(key);
      });
      cache.set(key, p);
      hit = p;
    }
    return hit;
  };
}

/** The wait before discovery attempt `failures + 1`: 2 s, doubling, at most 30 s. */
export function discoveryRetryMs(failures: number): number {
  return Math.min(2_000 * 2 ** Math.max(0, failures), 30_000);
}
