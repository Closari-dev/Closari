// The house pool as the chain has it, read in one block: everything that decides about money on the pool page. The API's
// figures are for the display only.
import { housePoolAbi } from "@closari/core";
import { type Address, erc20Abi, type PublicClient, zeroAddress } from "viem";
import { formatUsdg } from "./format.ts";
import type { Dated } from "./settled.ts";

/** HousePool's cap on what others than its own depositor put in. */
export const depositCapAbi = [
  {
    type: "function",
    name: "depositCap",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

export type PoolState = {
  block: bigint;
  blockTs: number;
  /** USDG base units; 0n is closed. */
  cap: bigint;
  /** The team's own address: the cap does not hold for it. */
  depositor: Address;
  navDeposit: bigint;
  navInstant: bigint;
  supply: bigint;
  freeCash: bigint;
  queueEstimate: bigint;
  exitFeeBps: number;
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
      reader.readContract({ ...at, abi: depositCapAbi, functionName: "depositCap" }),
      reader.readContract({ ...at, functionName: "depositor" }),
      reader.readContract({ ...at, functionName: "navDeposit" }),
      reader.readContract({ ...at, functionName: "navInstant" }),
      reader.readContract({ ...at, functionName: "totalSupply" }),
      reader.readContract({ ...at, functionName: "freeCash" }),
      reader.readContract({ ...at, functionName: "queuedAssetsEstimate" }),
      reader.readContract({ ...at, functionName: "limits" }),
    ]);
  const [freeze, tradedLive, shares, owed, usdg] = await Promise.all([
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
  /** `room`: what the cap leaves; null for the pool's own depositor. `pausesAt`: when a set freeze begins. */
  | { kind: "open"; room: bigint | null; pausesAt: number | null };

type StateInput = Pick<
  PoolState,
  "cap" | "depositor" | "navDeposit" | "freezeFrom" | "tradedLive" | "blockTs"
>;

/** Closed before frozen, frozen before full: as the API's `deposits.status`. */
export function depositState(p: StateInput, account: Address | null): DepositState {
  const own = account !== null && account.toLowerCase() === p.depositor.toLowerCase();
  if (!own && p.cap === 0n) return { kind: "closed" };
  if (p.tradedLive > 0n && p.freezeFrom !== null && p.blockTs >= p.freezeFrom)
    return { kind: "frozen" };
  const room = own ? null : p.cap > p.navDeposit ? p.cap - p.navDeposit : 0n;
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
  open: null,
};
export const depositStateText = (s: DepositState): string | null => STATE_TEXT[s.kind];

/** Why this amount cannot go in, or null. */
export function depositRefusal(
  p: StateInput & Pick<PoolState, "usdg">,
  account: Address | null,
  assets: bigint,
): string | null {
  const s = depositState(p, account);
  if (s.kind !== "open") return depositStateText(s);
  if (s.room !== null && assets > s.room) return overCapText(s.room);
  if (assets > p.usdg) return `Your wallet holds ${formatUsdg(p.usdg)}.`;
  return null;
}

/** Shares for a deposit, as HousePool._deposit counts them: floor(assets × supply / navDeposit). */
export function sharesFor(assets: bigint, p: Pick<PoolState, "navDeposit" | "supply">): bigint {
  return p.navDeposit === 0n || p.supply === 0n ? 0n : (assets * p.supply) / p.navDeposit;
}
