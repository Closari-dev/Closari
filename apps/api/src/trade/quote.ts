import { clsrStakingAbi, iLMSRMarketAbi, lmsr, settlementOracleAbi } from "@closari/core";
import { fromTs, type Sql, toAddress } from "@closari/db";
import { withErrors } from "@closari/service";
import type { Abi, Address } from "viem";
import type { ApiDeps } from "../deps.ts";
import { ApiError } from "../errors.ts";
import { revertOf } from "./revert.ts";

const RAMP_WINDOW = 1_800;
const ZERO = "0x0000000000000000000000000000000000000000";
const MARKET_ABI = withErrors(iLMSRMarketAbi as Abi);
export type MarketMeta = {
  address: Address;
  token: Address;
  dayId: number;
  kind: number;
  n: number;
  bWad: bigint;
  openTs: number;
  haltTs: number;
};
export type Quote = {
  block: number;
  blockTs: number;
  side: "buy" | "sell";
  outcome: number;
  shares: string;
  gross: string;
  fee: string;
  total: string;
  avgPriceWad: string;
  pricesWad: string[];
  priceAfterWad: string[];
  priceAfterSource: "offchain";
  discountBps: number;
  rampActive: boolean;
  haltTs: number;
};

const secs = (v: string | Date) => Math.floor(fromTs(v).getTime() / 1_000);

export async function marketMeta(sql: Sql, market: Address): Promise<MarketMeta> {
  const [m] = await sql<
    {
      token: Buffer;
      day_id: number;
      kind: number;
      n: number;
      b_wad: string;
      open_ts: string;
      halt_ts: string;
    }[]
  >`select token, day_id, kind, n, b_wad::text, open_ts, halt_ts from markets
    where address = ${Buffer.from(market.slice(2), "hex")}`;
  if (!m) throw new ApiError("NOT_FOUND", { market });
  return {
    address: market,
    token: toAddress(m.token),
    dayId: m.day_id,
    kind: m.kind,
    n: m.n,
    bWad: BigInt(m.b_wad),
    openTs: secs(m.open_ts),
    haltTs: secs(m.halt_ts),
  };
}

type Settled<T> = { ok: true; v: T } | { ok: false; e: unknown };
const settle = <T>(p: Promise<T>): Promise<Settled<T>> =>
  p.then(
    (v) => ({ ok: true as const, v }),
    (e) => ({ ok: false as const, e }),
  );
function value<T>(s: Settled<T>): T {
  if (s.ok) return s.v;
  const name = revertOf(s.e);
  if (name) throw new ApiError("SIMULATION_REVERTED", { error: name });
  throw s.e;
}

/** Spec §8.3 (D33): the contract's own quote, prices and state at one pinned head block N. */
export async function quoteAt(
  deps: ApiDeps,
  m: MarketMeta,
  i: { outcome: number; shares: bigint; side: "buy" | "sell"; account?: Address },
): Promise<Quote> {
  const client = deps.client;
  if (!client) throw new ApiError("UPSTREAM_RPC");
  if (i.outcome >= m.n) throw new ApiError("BAD_REQUEST", { field: "outcome" });
  if (i.shares <= 0n) throw new ApiError("BAD_REQUEST", { field: "shares" });
  const head = await deps.chain.head();
  const read = <T>(address: Address, abi: unknown, functionName: string, args: unknown[] = []) =>
    settle(
      client.readContract({
        address,
        abi,
        functionName,
        args,
        blockNumber: head.number,
      } as never) as Promise<T>,
    );
  const [state, prices, q, discount, open] = await Promise.all([
    read<number>(m.address, MARKET_ABI, "state"),
    read<readonly bigint[]>(m.address, MARKET_ABI, "prices"),
    read<readonly [bigint, bigint]>(
      m.address,
      MARKET_ABI,
      i.side === "buy" ? "quoteBuy" : "quoteSell",
      [i.outcome, i.shares, i.account ?? ZERO],
    ),
    i.account
      ? read<number>(deps.contracts.staking, clsrStakingAbi, "discountBps", [i.account])
      : settle(Promise.resolve(0)),
    m.kind === 2
      ? read<{ final_: boolean }>(deps.contracts.oracle, settlementOracleAbi, "openResult", [
          m.token,
          m.dayId,
        ])
      : settle(Promise.resolve({ final_: true })),
  ]);
  // The state is checked first: a final market's quote can revert, and that is MARKET_NOT_TRADING.
  if (Number(value(state)) !== 0) throw new ApiError("MARKET_NOT_TRADING", { market: m.address });
  if (head.timestamp >= m.haltTs)
    throw new ApiError("MARKET_HALTED", { market: m.address, haltTs: m.haltTs });
  if (m.kind === 2 && head.timestamp >= m.openTs && !value(open).final_)
    throw new ApiError("AWAITING_OPEN", { market: m.address });
  const before = value(prices);
  const [gross, fee] = value(q);
  const after = lmsr.pricesAfter(before, m.bWad, i.outcome, i.shares, i.side === "buy");
  return {
    block: Number(head.number),
    blockTs: head.timestamp,
    side: i.side,
    outcome: i.outcome,
    shares: i.shares.toString(),
    gross: gross.toString(),
    fee: fee.toString(),
    total: (i.side === "buy" ? gross + fee : gross - fee).toString(),
    avgPriceWad: ((gross * 10n ** 18n) / i.shares).toString(),
    pricesWad: before.map(String),
    priceAfterWad: after.map(String),
    priceAfterSource: "offchain",
    discountBps: Number(value(discount)),
    rampActive: head.timestamp >= m.haltTs - RAMP_WINDOW,
    haltTs: m.haltTs,
  };
}
