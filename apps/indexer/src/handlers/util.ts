import { jsonSafe } from "@closari/db";
import { type Address, getAddress } from "viem";
import { type PageCtx, tsOf } from "../context.ts";
import type { Decoded } from "../decode.ts";

export const ZERO = "0x0000000000000000000000000000000000000000";

export function base(ev: Decoded, pc: PageCtx) {
  return {
    block: ev.block,
    blockHash: ev.blockHash,
    tx: ev.tx,
    logIndex: ev.logIndex,
    ts: tsOf(pc, ev.block),
  };
}

export function argsOf(ev: Decoded) {
  const a = ev.args;
  return {
    addr: (k: string): Address => getAddress(a[k] as Address),
    big: (k: string): bigint => BigInt(a[k] as bigint | number),
    num: (k: string): number => Number(a[k]),
    bool: (k: string): boolean => Boolean(a[k]),
    bigs: (k: string): bigint[] => (a[k] as readonly bigint[]).map((x) => BigInt(x)),
    addrs: (k: string): Address[] => (a[k] as readonly Address[]).map((x) => getAddress(x)),
    raw: (k: string): unknown => a[k],
  };
}

export const json = (v: unknown) => jsonSafe(v) as Record<string, unknown>;
export const strs = (xs: readonly bigint[]) => xs.map((x) => x.toString());
export const key = (...p: (string | number | bigint)[]) => p.join("|");

/** Unix seconds from a contract (a uint256 that can be anything) to a Date, or null when 0 or outside the Date range. */
export const tsOrNull = (secs: bigint): Date | null =>
  secs === 0n || secs > 8_640_000_000_000n ? null : new Date(Number(secs) * 1_000);
