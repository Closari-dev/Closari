// The house pool as the chain has it, read in one block: everything that decides about money on the pool page. The API's
// figures are for the display only.
import { housePoolAbi, poolCopy } from "@closari/core";
import { type Address, erc20Abi, type PublicClient, zeroAddress } from "viem";
import type { Pool } from "./api/types.ts";
import { bpsToPct, formatUsdg } from "./format.ts";
import { previewInstant } from "./lp.ts";
import type { Dated } from "./settled.ts";

export type PoolState = {
  block: bigint;
  blockTs: number;
  /** USDG base units; 0n is closed. Null: not read. That stops deposits only, never an exit. */
  cap: bigint | null;
  /** The team's own address: the cap does not hold for it. */
  depositor: Address;
  navDeposit: bigint;
  navInstant: bigint;
  supply: bigint;
  freeCash: bigint;
  queueEstimate: bigint;
  exitFeeBps: number;
  /** What the open markets together can use of the pool. */
  maxReservedBps: number;
  /** The least a queued request must be worth, in USDG base units; null: not read, and the contract decides alone. */
  minRequest: bigint | null;
  /** From this block time deposits are refused while a traded market is open; null when no freeze is set. */
  freezeFrom: number | null;
  tradedLive: bigint;
  /** The connected account's own figures; all 0n without one. */
  shares: bigint;
  owed: bigint;
  usdg: bigint;
};

export async function readPoolState(
  reader: PublicClient,
  c: { pool: Address; usdg: Address },
  account: Address | null,
): Promise<PoolState> {
  const b = await reader.getBlock({ blockTag: "latest" });
  const at = { address: c.pool, abi: housePoolAbi, blockNumber: b.number } as const;
  const who = [account ?? zeroAddress] as const;
  const [cap, depositor, navDeposit, navInstant, supply, freeCash, queueEstimate, limits] =
    await Promise.all([
      reader.readContract({ ...at, functionName: "depositCap" }).catch(() => null),
      reader.readContract({ ...at, functionName: "depositor" }),
      reader.readContract({ ...at, functionName: "navDeposit" }),
      reader.readContract({ ...at, functionName: "navInstant" }),
      reader.readContract({ ...at, functionName: "totalSupply" }),
      reader.readContract({ ...at, functionName: "freeCash" }),
      reader.readContract({ ...at, functionName: "queuedAssetsEstimate" }),
      reader.readContract({ ...at, functionName: "limits" }),
    ]);
  const [minRequest, freeze, tradedLive, shares, owed, usdg] = await Promise.all([
    reader.readContract({ ...at, functionName: "MIN_REQUEST" }).catch(() => null),
    reader.readContract({ ...at, functionName: "freezeFrom" }),
    reader.readContract({ ...at, functionName: "tradedLiveMarkets" }),
    account ? reader.readContract({ ...at, functionName: "balanceOf", args: who }) : 0n,
    account ? reader.readContract({ ...at, functionName: "owedWithdrawal", args: who }) : 0n,
    account
      ? reader.readContract({
          address: c.usdg,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: who,
          blockNumber: b.number,
        })
      : 0n,
  ]);
  // HousePool's unset freeze is type(uint64).max.
  const from = Number(freeze);
  return {
    block: b.number,
    blockTs: Number(b.timestamp),
    cap,
    depositor,
    navDeposit,
    navInstant,
    supply,
    freeCash,
    queueEstimate,
    exitFeeBps: Number(limits[2]),
    maxReservedBps: Number(limits[1]),
    minRequest,
    freezeFrom: Number.isSafeInteger(from) ? from : null,
    tradedLive,
    shares,
    owed,
    usdg,
  };
}

/** With the block that it was read at, for reads that must show the user's own transactions. */
export const datedPoolState = async (
  ...args: Parameters<typeof readPoolState>
): Promise<Dated<PoolState>> => {
  const value = await readPoolState(...args);
  return { value, block: Number(value.block) };
};

/** HousePool.DEAD_SHARES, a constant in the contract. */
const DEAD_SHARES = 1_000n;

export type DepositState =
  | { kind: "closed" }
  | { kind: "frozen" }
  | { kind: "full" }
  | { kind: "unknown" }
  /** `room`: what the cap leaves; null for the pool's own depositor. `pausesAt`: when a set freeze begins. */
  | { kind: "open"; room: bigint | null; pausesAt: number | null };

type StateInput = Pick<
  PoolState,
  "cap" | "depositor" | "navDeposit" | "supply" | "freezeFrom" | "tradedLive" | "blockTs"
>;

/** Closed before frozen, frozen before full: as the API's `deposits.status`. */
export function depositState(p: StateInput, account: Address | null): DepositState {
  const own = account !== null && account.toLowerCase() === p.depositor.toLowerCase();
  if (!own && p.cap === null) return { kind: "unknown" };
  // Without a holder (the dead shares at most) the pool waits for its own depositor's money.
  if (!own && (p.cap === 0n || p.supply <= DEAD_SHARES)) return { kind: "closed" };
  if (p.tradedLive > 0n && p.freezeFrom !== null && p.blockTs >= p.freezeFrom)
    return { kind: "frozen" };
  const cap = p.cap ?? 0n;
  const room = own ? null : cap > p.navDeposit ? cap - p.navDeposit : 0n;
  if (room === 0n) return { kind: "full" };
  return { kind: "open", room, pausesAt: p.tradedLive > 0n ? p.freezeFrom : null };
}

export const CLOSED_TEXT = "Deposits are closed. Withdrawals stay open.";
export const FROZEN_TEXT =
  "Deposits are paused until the day's traded markets are settled. Withdrawals stay open.";
export const FULL_TEXT =
  "The pool has reached its cap, so there is no room for a deposit now. Withdrawals stay open.";
export const NOT_ACCEPTED = "Read the list and tick the box before you deposit.";
export const overCapText = (room: bigint): string =>
  `This is more than the pool's cap allows. There is room for ${formatUsdg(room)}.`;

const STATE_TEXT: Readonly<Record<DepositState["kind"], string | null>> = {
  closed: CLOSED_TEXT,
  frozen: FROZEN_TEXT,
  full: FULL_TEXT,
  unknown: "The pool's cap could not be read from the network, so deposits are off for now.",
  open: null,
};
export const depositStateText = (s: DepositState): string | null => STATE_TEXT[s.kind];

/** The least a deposit can be: the API's setting, or core's while the API cannot be read. */
export const leastDeposit = (pool: Pool | null): bigint =>
  pool ? BigInt(pool.deposits.min) : poolCopy.MIN_DEPOSIT;

/** Why this amount cannot go in, or null. */
export function depositRefusal(
  p: StateInput & Pick<PoolState, "usdg" | "navInstant">,
  account: Address | null,
  assets: bigint,
  least: bigint,
): string | null {
  const s = depositState(p, account);
  if (s.kind !== "open") return depositStateText(s);
  if (s.room !== null && assets > s.room) return overCapText(s.room);
  // A rule of the site and the API, not of the contract; the team's own address is free of it, as of the cap.
  if (s.room !== null && assets < least) return `A deposit is at least ${formatUsdg(least)}.`;
  if (account !== null && assets > p.usdg) return `Your wallet holds ${formatUsdg(p.usdg)}.`;
  return entryOf(assets, p).stretched ? STRETCHED_TEXT : null;
}

/** Shares for a deposit, as HousePool._deposit counts them: floor(assets × supply / navDeposit). */
export function sharesFor(assets: bigint, p: Pick<PoolState, "navDeposit" | "supply">): bigint {
  return p.navDeposit === 0n || p.supply === 0n ? 0n : (assets * p.supply) / p.navDeposit;
}

/** Of the amount, what the shares must be worth right after the deposit, in percent. */
const LEAST_WORTH_PCT = 99n;
export const STRETCHED_TEXT =
  "Open trades stretch the pool's price. Wait until the day is settled.";
export const BEST_TIME = "The best time is after the day's settlement and before the next trades.";

export type Entry = {
  shares: bigint;
  /** What the shares can be given back for right after the deposit, before the exit fee. */
  worth: bigint;
  /** The fewest shares that are still worth LEAST_WORTH_PCT of the amount. */
  minShares: bigint;
  /** The deposit costs more than that at once. */
  stretched: boolean;
};

/**
 * A deposit buys at the open markets' best case (navDeposit) and is worth their worst case (navInstant). Trades pull the
 * two apart, and somebody can do it on purpose, so the limit comes from the worth and not from the price paid:
 * shares × (navInstant + assets) / (supply + shares) ≥ 99% of assets, solved for the shares and rounded up.
 */
export function entryOf(
  assets: bigint,
  p: Pick<PoolState, "navDeposit" | "navInstant" | "supply">,
): Entry {
  const shares = sharesFor(assets, p);
  const worth = previewInstant(shares, p.navInstant + assets, p.supply + shares, 0).gross;
  const top = LEAST_WORTH_PCT * assets * p.supply;
  const under = 100n * p.navInstant + (100n - LEAST_WORTH_PCT) * assets;
  const minShares = under === 0n ? 0n : (top + under - 1n) / under;
  return { shares, worth, minShares, stretched: shares < minShares };
}

/** What the withdrawal forms count with: the chain's figures, or the API's while the chain cannot be read. */
export type ExitFigures = Pick<
  PoolState,
  "navInstant" | "supply" | "freeCash" | "queueEstimate" | "exitFeeBps" | "minRequest"
>;
export function exitFigures(state: PoolState | null, pool: Pool | null): ExitFigures | null {
  if (state) return state;
  if (!pool) return null;
  return {
    navInstant: BigInt(pool.navInstant),
    supply: BigInt(pool.totalSupply),
    freeCash: BigInt(pool.freeCash),
    queueEstimate: BigInt(pool.queue.estimate),
    exitFeeBps: pool.limits.exitFeeBps,
    minRequest: pool.queue.minRequest === null ? null : BigInt(pool.queue.minRequest),
  };
}

/** What a small holder can meet at the instant withdrawal: the queue goes first, and is closed to them. */
export const smallHolderText = (f: ExitFigures | null): string =>
  `Queued withdrawals go first. When others have queued so much that the queue takes all of the pool's free cash, a holder of less than ${f && f.minRequest !== null ? formatUsdg(f.minRequest) : "the least request"} waits until the evening's last settlement.`;

/** Why these shares cannot be queued, or null: HousePool refuses a request worth less than its minimum. */
export function requestRefusal(shares: bigint, f: ExitFigures | null): string | null {
  if (!f || f.minRequest === null) return null;
  const value = previewInstant(shares, f.navInstant, f.supply, 0).gross;
  if (value >= f.minRequest) return null;
  return `A queued withdrawal must be worth at least ${formatUsdg(f.minRequest)}; this one is worth ${formatUsdg(value)} now. Use the instant withdrawal: it has no minimum, and its fee is ${bpsToPct(f.exitFeeBps)}.`;
}
