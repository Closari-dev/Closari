import { clsrStakingAbi, housePoolAbi, iLMSRMarketAbi } from "@closari/core";
import type { ServiceContracts } from "@closari/service";
import { type Address, getAddress, type PublicClient, parseAbi } from "viem";
import { readsOf } from "./reads.ts";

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
  /** The cap on the whole pool for deposits, 0 when they are closed; null when it could not be read. */
  depositCap: bigint | null;
  /** How far the timelock can ever raise two limits (constants of the pool); null when they could not be read. */
  reservedCapBps: number | null;
  exitFeeCapBps: number | null;
  /** The least worth of a withdrawal request; null when it could not be read. */
  minRequest: bigint | null;
  /** When deposits freeze (unix seconds); null when no freeze is set. */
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

/** HousePool.freezeFrom while no traded market is open. */
const NO_FREEZE = 2n ** 64n - 1n;

export type ApiChain = {
  head(): Promise<{ number: bigint; timestamp: number }>;
  marketLive(m: Address): Promise<{ block: bigint; state: number; pricesWad: bigint[] }>;
  claimable(m: Address, account: Address): Promise<bigint>;
  pool(): Promise<PoolLiveRead>;
  account(a: Address): Promise<AccountLiveRead>;
  tiers(): Promise<bigint[]>;
  /** The timelock's minimum delay in seconds. Throws when it cannot be read. */
  minDelay(): Promise<number>;
  /** The team's address, which no cap binds. Throws when it cannot be read. */
  depositor(): Promise<Address>;
};

const timelockAbi = parseAbi(["function minDelay() view returns (uint256)"]);

/** The discount (and rate) tier: how many set thresholds the mature stake reaches; unset thresholds give 0. */
export function tierOf(mature: bigint, tiers: readonly bigint[]): number {
  return tiers.filter((t) => t > 0n && mature >= t).length;
}

export function rpcChain(client: PublicClient, c: ServiceContracts): ApiChain {
  let timelock: Address | null = null;
  let depositor: Address | null = null;
  const shared = readsOf(client);
  const r = <T>(
    address: Address,
    abi: unknown,
    functionName: string,
    args: unknown[] = [],
    blockNumber?: bigint,
  ): Promise<T> => {
    const call = { address, abi, functionName, args };
    return blockNumber === undefined
      ? shared.head().then((h) => shared.read<T>(call, h.number))
      : shared.read<T>(call, blockNumber);
  };
  const chain: ApiChain = {
    head: () => shared.head(),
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
        depositCap,
        minRequest,
        reservedCap,
        exitFeeCap,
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
        p("freezeFrom"),
        // One of these figures must not take the rest of the answer with it.
        p("depositCap").catch(() => null),
        p("MIN_REQUEST").catch(() => null),
        p("MAX_RESERVED_BPS_CAP").catch(() => null),
        p("EXIT_FEE_BPS_CAP").catch(() => null),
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
        depositCap,
        minRequest,
        reservedCapBps: reservedCap === null ? null : Number(reservedCap),
        exitFeeCapBps: exitFeeCap === null ? null : Number(exitFeeCap),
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
      depositor ??= getAddress(await r<Address>(c.pool, housePoolAbi, "depositor"));
      return depositor;
    },
  };
  return chain;
}
