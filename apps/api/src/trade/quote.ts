import { iLMSRMarketAbi, iStockTokenAbi, lmsr } from "@closari/core";
import { fromTs, type Sql, toAddress } from "@closari/db";
import { LIVE_CHAIN_ID, MOCK_CHAIN_ID, secondsLate, withErrors } from "@closari/service";
import type { Abi, Address } from "viem";
import { TRADE_TOO_LARGE } from "../copy/messages.ts";
import type { ApiDeps } from "../deps.ts";
import { ApiError, toApiError } from "../errors.ts";
import { Lru } from "../lru.ts";
import { readsOf, STALE_MS } from "../reads.ts";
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
  closeTs: number;
  /** The stock token's multiplier when the day was listed. */
  multiplier: bigint;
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
      close_ts: string;
      multiplier: string;
    }[]
  >`select token, day_id, kind, n, b_wad::text, open_ts, halt_ts, close_ts, multiplier::text from markets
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
    closeTs: secs(m.close_ts),
    multiplier: BigInt(m.multiplier),
  };
}

/** From haltTs on the contract takes no trade; the result follows after closeTs, hours later. */
export const haltedError = (m: MarketMeta) =>
  new ApiError("MARKET_HALTED", { market: m.address, haltTs: m.haltTs, closeTs: m.closeTs });
export function assertNotHalted(m: MarketMeta, now: number): void {
  if (now >= m.haltTs) throw haltedError(m);
}

/** The time that decides whether a market still trades: the chain's, and the wall clock's when that is later. A node
 *  that lags or stands still gives an old head for as long as it does. A local chain keeps a time of its own. */
export const tradingTime = (
  deps: Pick<ApiDeps, "chainId" | "now">,
  head: { timestamp: number },
): number =>
  deps.chainId === MOCK_CHAIN_ID ? head.timestamp : Math.max(head.timestamp, deps.now());

/** So many seconds late is no quote given. More than the monitor's warning: a head is used for up to ten seconds when the RPC
 *  gives no newer one. */
export const LATE_LIMIT_S = 20;
/** Base builds a block every 200 ms and leaves none out, so after a halt it runs on time that is over. Its markets then trade
 *  past the real end of trading, and whoever gets a quote here would trade against people who know more. */
export function assertChainOnTime(
  deps: Pick<ApiDeps, "chainId" | "now" | "realTime">,
  head: { timestamp: number },
): void {
  // Another chain builds a block only when somebody sends something, and a local one has a time of its own.
  if (deps.chainId !== LIVE_CHAIN_ID) return;
  const late = secondsLate(head.timestamp, (deps.realTime ?? deps.now)());
  if (late > LATE_LIMIT_S) throw new ApiError("CHAIN_TIME_LATE", { secondsLate: late });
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
  const shared = readsOf(client);
  const head = await deps.chain.head();
  assertChainOnTime(deps, head);
  const read = <T>(address: Address, abi: unknown, functionName: string, args: unknown[] = []) =>
    settle(shared.read<T>({ address, abi, functionName, args }, head.number));
  const [state, prices, q, discount, multiplier] = await Promise.all([
    read<number>(m.address, MARKET_ABI, "state"),
    read<readonly bigint[]>(m.address, MARKET_ABI, "prices"),
    read<readonly [bigint, bigint]>(
      m.address,
      MARKET_ABI,
      i.side === "buy" ? "quoteBuy" : "quoteSell",
      [i.outcome, i.shares, i.account ?? ZERO],
    ),
    settle(i.account ? deps.chain.discountBps(i.account, head.number) : Promise.resolve(0)),
    read<bigint>(m.token, iStockTokenAbi, "uiMultiplier"),
  ]);
  // The state is checked first: a final market's quote can revert, and that is MARKET_NOT_TRADING.
  if (Number(value(state)) !== 0) throw new ApiError("MARKET_NOT_TRADING", { market: m.address });
  assertNotHalted(m, tradingTime(deps, head));
  // The market's own quote does not look at the token, but its trade does: with another multiplier than at the listing it is
  // refused (LMSRMarket, CorporateActionVisible). A quote for it would be a price that nobody can get.
  if (value(multiplier) !== m.multiplier)
    throw new ApiError("CORPORATE_ACTION_STOP", { market: m.address });
  const before = value(prices);
  // The market quotes trades that it then refuses, and in a small one an ordinary size is such a trade. What is only just
  // too large is left to the chain, for the prices are rounded.
  const maxShares = lmsr.maxTrade(before, m.bWad, i.outcome, i.side === "buy");
  if (i.shares > maxShares + 2n)
    throw new ApiError(
      "SIMULATION_REVERTED",
      { error: "PriceOutOfBounds", maxShares: maxShares.toString() },
      undefined,
      TRADE_TOO_LARGE,
    );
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

const lastQuotes = new WeakMap<object, Lru<string, { at: number; quote: Quote }>>();
/** For a visitor who looks and does not yet trade: when the chain cannot be read, the same quote of up to ten seconds ago,
 *  which names its block and time. A trade is always built on a new one. */
export async function quoteOrLast(
  deps: ApiDeps,
  m: MarketMeta,
  i: Parameters<typeof quoteAt>[2],
): Promise<Quote> {
  const key = `${m.address}|${i.side}|${i.outcome}|${i.shares}|${i.account ?? ""}`;
  const known = lastQuotes.get(deps.sql) ?? new Lru<string, { at: number; quote: Quote }>(5_000);
  lastQuotes.set(deps.sql, known);
  try {
    const quote = await quoteAt(deps, m, i);
    known.set(key, { at: Date.now(), quote });
    return quote;
  } catch (e) {
    const last = known.get(key);
    if (toApiError(e).code !== "UPSTREAM_RPC" || !last || Date.now() - last.at > STALE_MS) throw e;
    assertNotHalted(m, tradingTime(deps, { timestamp: last.quote.blockTs }));
    return last.quote;
  }
}
