import { clsrStakingAbi, housePoolAbi, iLMSRMarketAbi } from "@closari/core";
import type { ServiceContracts } from "@closari/service";
import { type Address, getAddress, type PublicClient, parseAbi } from "viem";

export type PoolLiveRead = {
  block: bigint;
  freeCash: bigint;
  reserved: bigint;
  navInstant: bigint;
  navDeposit: bigint;
  totalSupply: bigint;
  queuedShares: bigint;
  queueHead: bigint;
  queueTail: bigint;
  queuedAssetsEstimate: bigint;
  owedTotal: bigint;
  /** When deposits freeze (unix seconds), or null when no freeze is set. */
  freezeFrom: number | null;
  limits: { maxBudgetBps: number; maxReservedBps: number; exitFeeBps: number };
};
export type AccountLiveRead = {
  lpBalance: bigint;
  owedWithdrawal: bigint;
  matureOf: bigint;
  pendingAmount: bigint;
  pendingSince: number;
  discountBps: number;
};

/** HousePool's freezeFrom when no freeze is set (no market traded since tradedLive was last 0). */
export const NO_FREEZE = 2n ** 64n - 1n;

export type ApiChain = {
  head(): Promise<{ number: bigint; timestamp: number }>;
  marketLive(m: Address): Promise<{ block: bigint; state: number; pricesWad: bigint[] }>;
  claimable(m: Address, account: Address): Promise<bigint>;
  pool(): Promise<PoolLiveRead>;
  account(a: Address): Promise<AccountLiveRead>;
  tiers(): Promise<bigint[]>;
  /** The timelock's minimum delay in seconds. Throws when it cannot be read. */
  minDelay(): Promise<number>;
  /** The only address the pool takes deposits from. Throws when it cannot be read. */
  depositor(): Promise<Address>;
};

const timelockAbi = parseAbi(["function minDelay() view returns (uint256)"]);
/** Declared by HousePool itself, not by its frozen interface (M9 H3). */
const depositorAbi = parseAbi(["function depositor() view returns (address)"]);

/** The discount (and rate) tier: how many set thresholds the mature stake reaches; unset thresholds give 0. */
export function tierOf(mature: bigint, tiers: readonly bigint[]): number {
  return tiers.filter((t) => t > 0n && mature >= t).length;
}

export function rpcChain(client: PublicClient, c: ServiceContracts): ApiChain {
  let timelock: Address | null = null;
  let depositor: Address | null = null;
  let head: { at: number; v: Promise<{ number: bigint; timestamp: number }> } | null = null;
  const r = <T>(
    address: Address,
    abi: unknown,
    functionName: string,
    args: unknown[] = [],
    blockNumber?: bigint,
  ) =>
    client.readContract({ address, abi, functionName, args, blockNumber } as never) as Promise<T>;
  const chain: ApiChain = {
    head() {
      if (!head || Date.now() - head.at > 250) {
        const v = client
          .getBlock()
          .then((b) => ({ number: b.number as bigint, timestamp: Number(b.timestamp) }));
        head = { at: Date.now(), v };
        v.catch(() => {
          head = null;
        });
      }
      return head.v;
    },
    async marketLive(m) {
      const { number } = await chain.head();
      const [state, pricesWad] = await Promise.all([
        r<number>(m, iLMSRMarketAbi, "state", [], number),
        r<readonly bigint[]>(m, iLMSRMarketAbi, "prices", [], number),
      ]);
      return { block: number, state: Number(state), pricesWad: [...pricesWad] };
    },
    claimable: (m, a) => r<bigint>(m, iLMSRMarketAbi, "claimable", [a]),
    async pool() {
      const { number } = await chain.head();
      const p = (n: string) => r<bigint>(c.pool, housePoolAbi, n, [], number);
      const [
        freeCash,
        reserved,
        navInstant,
        navDeposit,
        totalSupply,
        queuedShares,
        queueHead,
        queueTail,
        queuedAssetsEstimate,
        owedTotal,
        freezeFrom,
        limits,
      ] = await Promise.all([
        p("freeCash"),
        p("reserved"),
        p("navInstant"),
        p("navDeposit"),
        p("totalSupply"),
        p("queuedShares"),
        p("queueHead"),
        p("queueTail"),
        p("queuedAssetsEstimate"),
        p("owedTotal"),
        r<bigint>(c.pool, housePoolAbi, "freezeFrom", [], number),
        r<readonly [number, number, number]>(c.pool, housePoolAbi, "limits", [], number),
      ]);
      return {
        block: number,
        freeCash,
        reserved,
        navInstant,
        navDeposit,
        totalSupply,
        queuedShares,
        queueHead,
        queueTail,
        queuedAssetsEstimate,
        owedTotal,
        freezeFrom: freezeFrom === NO_FREEZE ? null : Number(freezeFrom),
        limits: {
          maxBudgetBps: Number(limits[0]),
          maxReservedBps: Number(limits[1]),
          exitFeeBps: Number(limits[2]),
        },
      };
    },
    async account(a) {
      const [lpBalance, owedWithdrawal, matureOf, pending, discountBps] = await Promise.all([
        r<bigint>(c.pool, housePoolAbi, "balanceOf", [a]),
        r<bigint>(c.pool, housePoolAbi, "owedWithdrawal", [a]),
        r<bigint>(c.staking, clsrStakingAbi, "matureOf", [a]),
        r<readonly [bigint, bigint]>(c.staking, clsrStakingAbi, "pendingOf", [a]),
        r<number>(c.staking, clsrStakingAbi, "discountBps", [a]),
      ]);
      return {
        lpBalance,
        owedWithdrawal,
        matureOf,
        pendingAmount: pending[0],
        pendingSince: Number(pending[1]),
        discountBps: Number(discountBps),
      };
    },
    async tiers() {
      return [...(await r<readonly bigint[]>(c.staking, clsrStakingAbi, "tiers"))];
    },
    async minDelay() {
      // The pool's timelock address is immutable: once read, it is kept.
      timelock ??= await r<Address>(c.pool, housePoolAbi, "timelock");
      return Number(await r<bigint>(timelock, timelockAbi, "minDelay"));
    },
    async depositor() {
      // Immutable as well.
      depositor ??= getAddress(await r<Address>(c.pool, depositorAbi, "depositor"));
      return depositor;
    },
  };
  return chain;
}
