import type { Hex } from "viem";
import { formatClsr } from "./format.ts";

/** ClsrStaking.WARMUP: 7 days. */
export const WARMUP_SECONDS = 604_800;
/** ClsrStaking's base-fee discounts for tiers 1, 2 and 3. */
export const TIER_DISCOUNT_BPS: readonly number[] = [1_000, 2_000, 3_000];
export const STAKING_CLOSED = "Staking is not open yet.";
export const TIERS_UNSET = "Tier thresholds are not set yet";

/** True when every threshold is 0: the timelock has not set them (ClsrStaking.discountBps is 0). */
export function tiersUnset(thresholds: readonly bigint[]): boolean {
  return thresholds.every((t) => t === 0n);
}

/** The number of set thresholds at or below the mature stake (0–3); null when the tiers are unset. */
export function tierOf(thresholds: readonly bigint[], mature: bigint): number | null {
  if (tiersUnset(thresholds)) return null;
  return thresholds.filter((t) => t !== 0n && t <= mature).length;
}

/** When the warming stake starts to count: since + 7 days; null with nothing warming up. */
export function warmupEnd(pending: bigint, since: number): number | null {
  return pending === 0n || since === 0 ? null : since + WARMUP_SECONDS;
}

/** Unstaking takes the warming stake first: the part of `amount` above it comes from mature stake. */
export function fromMature(amount: bigint, pending: bigint): bigint {
  return amount > pending ? amount - pending : 0n;
}

export function unstakeWarning(amount: bigint, pending: bigint): string | null {
  const m = fromMature(amount, pending);
  if (m === 0n) return null;
  return `This takes ${formatClsr(m)} from mature stake, which lowers your discount tier at once.`;
}

/** ClsrStaking.stake resets the warm-up clock of the whole warming lot. */
export function restakeWarning(pending: bigint): string | null {
  if (pending === 0n) return null;
  return `Adding stake restarts the 7-day warm-up for the ${formatClsr(pending)} still warming up.`;
}

/** `credited` is the Staked event's amount: a token that takes a cut on transfers credits less than was sent. */
export function stakedText(credited: bigint | null): string {
  const what = credited === null ? "Stake confirmed" : `Staked ${formatClsr(credited)}`;
  return `${what}. It counts after the 7-day warm-up.`;
}

/** ClsrStaking.unstake takes exactly `amount` from the stake; the wallet can receive less. */
export function unstakedText(amount: bigint): string {
  return `${formatClsr(amount)} left your stake.`;
}

/** keyHash for ClosariApiKey: SHA-256 of the key's UTF-8 bytes, as 0x hex. */
export async function apiKeyHash(key: string): Promise<Hex> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return `0x${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}
