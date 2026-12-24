// The house pool as the chain has it, read in one block: everything that decides about money on the pool page. The API's
// figures are for the display only.
import { housePoolAbi, poolCopy, poolMath } from "@closari/core";
import { type Address, erc20Abi, type PublicClient, zeroAddress } from "viem";
import type { Pool } from "./api/types.ts";
import { bpsToPct, etTime, formatUsdg } from "./format.ts";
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
  /** What a change can raise the exit fee and that part to; null: not read. */
  exitFeeCapBps: number | null;
  reservedCapBps: number | null;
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
  const [minRequest, exitCap, reservedCap, freeze, tradedLive, shares, owed, usdg] =
    await Promise.all([
      reader.readContract({ ...at, functionName: "MIN_REQUEST" }).catch(() => null),
      reader.readContract({ ...at, functionName: "EXIT_FEE_BPS_CAP" }).catch(() => null),
      reader.readContract({ ...at, functionName: "MAX_RESERVED_BPS_CAP" }).catch(() => null),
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
    exitFeeCapBps: exitCap,
    reservedCapBps: reservedCap,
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
  if (!own && (p.cap === 0n || p.supply <= poolMath.DEAD_SHARES)) return { kind: "closed" };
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
  again: number | null = null,
): string | null {
  const s = depositState(p, account);
  if (s.kind !== "open") return depositStateText(s);
  if (s.room !== null && assets > s.room) return overCapText(s.room);
  // A rule of the site and the API, not of the contract; the team's own address is free of it, as of the cap.
  if (s.room !== null && assets < least) return `A deposit is at least ${formatUsdg(least)}.`;
  if (account !== null && assets > p.usdg) return `Your wallet holds ${formatUsdg(p.usdg)}.`;
  return entryOf(assets, p).cost === "refused" ? refusedEntryText(again) : null;
}

export const BEST_TIME = "The best time is after the day's settlement and before the next trades.";

/** Under this part of the amount a deposit is refused; between it and core's MIN_ENTRY_BPS it is confirmed again. */
export const LEAST_ENTRY_BPS = 9_700n;
const BPS = 10_000n;

export type Entry = {
  shares: bigint;
  /** What the shares are worth right after the deposit, before the exit fee. */
  worth: bigint;
  /** What the deposit loses at once: "small" is shown, "confirm" needs a second yes, "refused" is not sent. */
  cost: "small" | "confirm" | "refused";
};

/** Deposits are priced at the open markets' best case and worth their worst: trades pull the two apart, and somebody can do
 *  that on purpose just before a deposit. */
export function entryOf(
  assets: bigint,
  p: Pick<PoolState, "navDeposit" | "navInstant" | "supply">,
): Entry {
  const { shares, worth, fair } = poolMath.depositQuote({ ...p, totalSupply: p.supply }, assets);
  const cost = fair ? "small" : worth * BPS >= assets * LEAST_ENTRY_BPS ? "confirm" : "refused";
  return { shares, worth, cost };
}

/** The fewest shares that are worth `least` right after the deposit: shares × (navInstant + assets) / (supply + shares) ≥
 *  least, solved for the shares and rounded up. */
export function sharesWorth(
  least: bigint,
  assets: bigint,
  p: Pick<PoolState, "navInstant" | "supply">,
): bigint {
  const den = p.navInstant + assets - least;
  return den > 0n ? (least * p.supply + den - 1n) / den : 0n;
}

export const confirmEntryText = (assets: bigint, worth: bigint): string =>
  `Your deposit would be worth ${formatUsdg(worth, 2)} at once: ${formatUsdg(assets - worth)} go to those who are in the pool already. After the day's settlement this cost is gone.`;
/** `again`: the earliest time at which the day can be settled; null when not known. */
export const refusedEntryText = (again: number | null): string =>
  `Open trades stretch the pool's price: this deposit would lose more than 3% at once. ${again === null ? "Try again after the day's settlement." : `Try again after ${etTime(again)}, when the day is settled.`}`;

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

/** Why these shares cannot be queued, or null: HousePool refuses a request worth less than its minimum. */
export function requestRefusal(shares: bigint, f: ExitFigures | null): string | null {
  if (!f || f.minRequest === null) return null;
  const value = previewInstant(shares, f.navInstant, f.supply, 0).gross;
  if (value >= f.minRequest) return null;
  return `A queued withdrawal must be worth at least ${formatUsdg(f.minRequest)}; this one is worth ${formatUsdg(value)} now. Use the instant withdrawal: it has no minimum, and its fee is ${bpsToPct(f.exitFeeBps)}.`;
}
