import {
  housePoolAbi,
  iStockTokenAbi,
  iUSDGAbi,
  lMSRMarketAbi,
  proof,
  type steps,
} from "@closari/core";
import { toAddress } from "@closari/db";
import {
  type BothHeads,
  headsOf,
  MOCK_CHAIN_ID,
  mapLimit,
  rawGetLogs,
  resolveStocks,
  type ServiceContracts,
  STOCK_EVENTS,
  StockMismatchError,
  viewOf,
} from "@closari/service";
import { sql as dsql } from "drizzle-orm";
import { type Address, type Log, type PublicClient, parseAbi } from "viem";
import type { IndexerCtx } from "../context.ts";
import type {
  BundleRow,
  DayVoids,
  FeedRow,
  MarketLive,
  PoolLive,
  SettledRound,
  VoidLoss,
} from "./checks.ts";
import { rpcTimelockChain, type TimelockChain, timelockOf } from "./timelock.ts";

/** Every read is pinned to `block` (the indexer's cursor): one block's state, the one the database holds. */
export type MonitorChain = {
  pool(block: bigint): Promise<PoolLive>;
  markets(addresses: Address[], block: bigint): Promise<Omit<MarketLive, "returned">[]>;
  /** Both RPC heads; absent in stubs (the indexer's last tick is used). */
  heads?(): Promise<BothHeads>;
  /** The factory's timelock; absent in stubs, which then skip its checks. */
  timelock?: TimelockChain;
  /** The Chainlink proxies, at the head (spec §11.6); absent in stubs, which then skip the feed checks. */
  feeds?: FeedChain;
  /** What a stock token says about its multiplier; absent in stubs, which then have no steps. */
  steps?(token: Address, block: bigint): Promise<steps.StepState>;
  /** What is wrong with these addresses of stocks, or null; absent in stubs. */
  stocks?(named: { address: Address; ticker: string }[]): Promise<string | null>;
  /** STOCK_EVENTS of these addresses, both blocks included; absent in stubs. */
  stockLogs?(address: Address[], from: number, to: number): Promise<Log[]>;
  /** Where the pause of a listed address stands; null when it is no view. Absent in stubs. */
  registryOf?(token: Address): Promise<Address | null>;
  /** Whether the stock token's price is paused, as the settlement reads it; absent in stubs. A read that fails throws: it says
   *  nothing about a pause. */
  oraclePaused?(token: Address, block: bigint): Promise<boolean>;
};

export type FeedRead = { roundId: bigint; answer: bigint; updatedAt: number };
/** Answers null only for a contract revert or an empty return (proof.isRevert); a transport error, a rate limit or a
 *  timeout is thrown, so an RPC outage fails the job (and raises jobFailed) instead of reading as "no data". */
export type FeedChain = {
  /** latestRoundData through the proxy; null when it reverts. */
  latest(feed: Address): Promise<FeedRead | null>;
  /** accessController(); null when the proxy has no such function or reverts. */
  accessController(feed: Address): Promise<Address | null>;
  /** The answers of the current phase's rounds written at or after `since`, oldest to newest (at most `max` reads). */
  answersSince(feed: Address, since: number, max: number): Promise<bigint[]>;
};

const feedAbi = parseAbi([
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
  "function getRoundData(uint80) view returns (uint80, int256, uint256, uint256, uint80)",
  "function accessController() view returns (address)",
]);
const MASK64 = (1n << 64n) - 1n;
/** Concurrent getRoundData reads in one step walk: bounded, so the walk never floods the RPC. */
export const FEED_READ_CONCURRENCY = 4;

export function rpcFeedChain(client: PublicClient): FeedChain {
  const round = async (feed: Address, functionName: string, args: unknown[]) => {
    try {
      const r = (await client.readContract({
        address: feed,
        abi: feedAbi,
        functionName,
        args,
      } as never)) as readonly [bigint, bigint, bigint, bigint, bigint];
      return { roundId: r[0], answer: r[1], updatedAt: Number(r[3]) };
    } catch (e) {
      if (proof.isRevert(e)) return null;
      throw e;
    }
  };
  return {
    latest: (feed) => round(feed, "latestRoundData", []),
    async accessController(feed) {
      try {
        return (await client.readContract({
          address: feed,
          abi: feedAbi,
          functionName: "accessController",
        } as never)) as Address;
      } catch (e) {
        if (proof.isRevert(e)) return null;
        throw e;
      }
    },
    async answersSince(feed, since, max) {
      const last = await round(feed, "latestRoundData", []);
      if (!last) return [];
      const phase = last.roundId >> 64n;
      const out: bigint[] = [];
      let n = last.roundId & MASK64;
      let left = max;
      while (n >= 1n && left > 0) {
        const ids: bigint[] = [];
        for (; ids.length < FEED_READ_CONCURRENCY && n >= 1n && left > 0; n--, left--) ids.push(n);
        const got = await Promise.all(
          ids.map((x) => round(feed, "getRoundData", [(phase << 64n) | x])),
        );
        for (const r of got) {
          if (!r || r.updatedAt === 0 || r.updatedAt < since) return out.reverse();
          out.push(r.answer);
        }
      }
      return out.reverse();
    },
  };
}

export function rpcMonitorChain(
  client: PublicClient,
  c: ServiceContracts,
  heads: () => Promise<BothHeads> = headsOf({ client }),
  chainId = MOCK_CHAIN_ID,
): MonitorChain {
  const r = <T>(
    blockNumber: bigint,
    address: Address,
    abi: unknown,
    functionName: string,
    args: unknown[] = [],
  ) =>
    client.readContract({ address, abi, functionName, args, blockNumber } as never) as Promise<T>;
  return {
    feeds: rpcFeedChain(client),
    timelock: rpcTimelockChain(client, timelockOf(client, c.factory)),
    async steps(token, block) {
      const ask = (name: string) => r<bigint>(block, token, iStockTokenAbi, name);
      const [uiMultiplier, newUIMultiplier, effectiveAt] = await Promise.all([
        ask("uiMultiplier"),
        ask("newUIMultiplier"),
        ask("effectiveAt"),
      ]);
      return { uiMultiplier, newUIMultiplier, effectiveAt };
    },
    stocks: (named) =>
      resolveStocks(client, chainId, c.allowList, named).then(
        () => null,
        (e) => {
          if (e instanceof StockMismatchError) return e.message;
          throw e;
        },
      ),
    stockLogs: (address, from, to) =>
      rawGetLogs(client)({
        address,
        events: [...STOCK_EVENTS],
        fromBlock: BigInt(from),
        toBlock: BigInt(to),
      }),
    registryOf: async (token) => (await viewOf(client, token))?.registry ?? null,
    oraclePaused: (token, block) => r<boolean>(block, token, iStockTokenAbi, "oraclePaused"),
    heads,
    async pool(block) {
      const [usdgBalance, freeCash, owedTotal, lpHeld, queuedShares, reserved, navInstant, limits] =
        await Promise.all([
          r<bigint>(block, c.usdg, iUSDGAbi, "balanceOf", [c.pool]),
          r<bigint>(block, c.pool, housePoolAbi, "freeCash"),
          r<bigint>(block, c.pool, housePoolAbi, "owedTotal"),
          r<bigint>(block, c.pool, housePoolAbi, "balanceOf", [c.pool]),
          r<bigint>(block, c.pool, housePoolAbi, "queuedShares"),
          r<bigint>(block, c.pool, housePoolAbi, "reserved"),
          r<bigint>(block, c.pool, housePoolAbi, "navInstant"),
          r<readonly [number, number, number]>(block, c.pool, housePoolAbi, "limits"),
        ]);
      const maxReservedBps = Number(limits[1]);
      return {
        ...{ usdgBalance, freeCash, owedTotal, lpHeld, queuedShares, reserved, navInstant },
        maxReservedBps,
      };
    },
    markets: (addresses, block) =>
      mapLimit(addresses, 8, async (m) => {
        const [state, cash, liability, feeEscrow, paidOut, balance] = await Promise.all([
          r<number>(block, m, lMSRMarketAbi, "state"),
          r<bigint>(block, m, lMSRMarketAbi, "cash"),
          r<bigint>(block, m, lMSRMarketAbi, "liability"),
          r<bigint>(block, m, lMSRMarketAbi, "feeEscrow"),
          r<bigint>(block, m, lMSRMarketAbi, "paidOut"),
          r<bigint>(block, c.usdg, iUSDGAbi, "balanceOf", [m]),
        ]);
        return { address: m, state: Number(state), cash, liability, feeEscrow, paidOut, balance };
      }),
  };
}

const q = async <T>(ix: IndexerCtx, s: ReturnType<typeof dsql>) =>
  (await ix.db.execute(s)) as unknown as T[];

/** Per trading day: final and voided close prices. A day counts once every listing of it is final, or once it is past
 *  the bell plus 30 minutes (`now`, unix seconds): a day half settled would read as a low void rate.
 *  A tie is no void here (KILL_CRITERIA): it voids a market, and the stock's day has a price, so its day_void is 0. */
export async function dayVoidData(ix: IndexerCtx, now: number): Promise<DayVoids[]> {
  const rows = await q<{ day_id: number; finals: string; voided: string }>(
    ix,
    dsql`select s.day_id, count(*) filter (where s.final)::text as finals,
           count(*) filter (where s.final and s.day_void <> 0)::text as voided
         from settlements s
         where s.kind = 0 and (
           not exists (select 1 from listings l where l.day_id = s.day_id)
           or s.day_id in (
             select l.day_id from listings l
             left join settlements f on f.token = l.token and f.day_id = l.day_id and f.kind = 0
             group by l.day_id
             having bool_and(coalesce(f.final, false))
               or max(l.close_ts) < to_timestamp(${now}::double precision) - interval '30 minutes'))
         group by s.day_id having count(*) filter (where s.final) > 0 order by s.day_id`,
  );
  return rows.map((r) => ({
    dayId: r.day_id,
    finals: Number(r.finals),
    voided: Number(r.voided),
  }));
}

export async function voidLossData(ix: IndexerCtx): Promise<VoidLoss[]> {
  const rows = await q<{ day_id: number; budget: string; returned: string }>(
    ix,
    dsql`select l.day_id,
      coalesce(sum(m.budget) filter (where m.state = 2 and m.swept), 0)::text as budget,
      coalesce(sum(m.swept_to_pool) filter (where m.state = 2 and m.swept), 0)::text as returned
    from (select distinct day_id from listings) l left join markets m on m.day_id = l.day_id
    group by l.day_id order by l.day_id`,
  );
  return rows.map((r) => ({
    dayId: r.day_id,
    budget: BigInt(r.budget),
    returned: BigInt(r.returned),
  }));
}

export async function lateSettlementData(ix: IndexerCtx) {
  const rows = await q<{ token: Buffer; day_id: number; close: string; final: boolean }>(
    ix,
    dsql`select l.token, l.day_id, extract(epoch from l.close_ts)::bigint::text as close,
           coalesce(s.final, false) as final
         from listings l left join settlements s
           on s.token = l.token and s.day_id = l.day_id and s.kind = 0
         where l.close_ts is not null`,
  );
  return rows.map((r) => ({
    token: toAddress(r.token),
    dayId: r.day_id,
    closeTs: Number(r.close),
    final: r.final,
  }));
}

/** Every change of the pool's deposit cap, in order. */
export async function depositCapData(ix: IndexerCtx) {
  const rows = await q<{ cap: string; tx: Buffer; ts: string }>(
    ix,
    dsql`select args->>'cap' as cap, tx, extract(epoch from ts)::bigint::text as ts
         from config_events where kind = 'DepositCapSet' order by block, log_index`,
  );
  return rows.map((r) => ({
    cap: BigInt(r.cap),
    tx: `0x${r.tx.toString("hex")}`,
    ts: Number(r.ts),
  }));
}

export async function guardianVoidData(ix: IndexerCtx) {
  const rows = await q<{ market: string; reason: string; tx: Buffer; ts: string }>(
    ix,
    dsql`select args->>'market' as market, args->>'reasonHash' as reason, tx,
           extract(epoch from ts)::bigint::text as ts
         from config_events where kind = 'GuardianVoided' order by block, log_index`,
  );
  return rows.map((r) => ({
    market: r.market,
    reasonHash: r.reason,
    tx: `0x${r.tx.toString("hex")}`,
    ts: Number(r.ts),
  }));
}

/** Every stored bundle, complete or not: `ok` is the verifier's verdict, `recompute_ok` is null for an incomplete one. */
export async function bundleData(ix: IndexerCtx): Promise<BundleRow[]> {
  const rows = await q<{
    token: Buffer;
    day_id: number;
    level: number;
    verify_ok: boolean;
    recompute_ok: boolean | null;
    expired: boolean;
    v: proof.Verification | string | null;
  }>(
    ix,
    dsql`select token, day_id, level, verify_ok, recompute_ok,
           coalesce(bundle->'close'->>'finalKind' = 'expired', false) as expired,
           case when level = 2 and rpc = 'archive' then bundle->'verification' end as v
         from proof_bundles`,
  );
  return rows.map((r) => ({
    token: toAddress(r.token),
    dayId: r.day_id,
    level: r.level,
    ok: r.verify_ok,
    recomputeOk: r.recompute_ok,
    expired: r.expired,
    sameBlock: sameBlockOf(r.v),
  }));
}

function sameBlockOf(raw: proof.Verification | string | null): BundleRow["sameBlock"] {
  if (raw === null) return null;
  const v = (typeof raw === "string" ? JSON.parse(raw) : raw) as proof.Verification;
  if (!proof.sameBlockShortfall(v)) return null;
  return v.checks["archive.token"] === undefined ? "token" : "latest";
}

/** The listed assets' feeds and bands. */
export async function feedRows(ix: IndexerCtx): Promise<FeedRow[]> {
  const rows = await q<{ token: Buffer; ticker: string; cl_feed: Buffer; tie_band_bps: number }>(
    ix,
    dsql`select token, ticker, cl_feed, tie_band_bps from assets where listed order by ticker`,
  );
  return rows.map((r) => ({
    token: toAddress(r.token),
    ticker: r.ticker,
    feed: toAddress(r.cl_feed),
    tieBandBps: r.tie_band_bps,
  }));
}

/** The asset's latest two settled days read through `feed` (newest to oldest): their close round, the latest round at
 *  settlement and when they settled (spec §16: an aggregator switch shows in these phases). */
export async function settledRounds(
  ix: IndexerCtx,
  token: Address,
  feed: Address,
): Promise<SettledRound[]> {
  const rows = await q<{ r: string; l: string; at: string }>(
    ix,
    dsql`select c.round_id::text as r, c.latest_round_id::text as l, extract(epoch from c.ts)::bigint::text as at
         from close_settlements c join listings li on li.token = c.token and li.day_id = c.day_id
         where c.token = ${Buffer.from(token.slice(2), "hex")} and li.cl_feed = ${Buffer.from(feed.slice(2), "hex")}
         order by c.day_id desc, c.block desc, c.log_index desc limit 2`,
  );
  return rows.map((r) => ({
    roundId: BigInt(r.r),
    latestRoundId: BigInt(r.l),
    settledAt: Number(r.at),
  }));
}

/** Markets not yet swept (spec §7: the invariant sweep). */
export async function unsweptMarkets(ix: IndexerCtx): Promise<Address[]> {
  return (
    await q<{ a: Buffer }>(
      ix,
      dsql`select address as a from markets where not swept order by day_id, slot`,
    )
  ).map((r) => toAddress(r.a));
}

/** What each market's pool Swept returned, as ingested (0 for a market not swept): the final form of I2 needs it. */
export async function sweptReturns(
  ix: IndexerCtx,
  markets: Address[],
): Promise<Map<Address, bigint>> {
  const out = new Map<Address, bigint>();
  if (markets.length === 0) return out;
  const rows = await q<{ a: Buffer; r: string }>(
    ix,
    dsql`select address as a, coalesce(swept_to_pool, 0)::text as r from markets
         where address in (${dsql.join(
           markets.map((m) => dsql`${Buffer.from(m.slice(2), "hex")}`),
           dsql`, `,
         )})`,
  );
  for (const r of rows) out.set(toAddress(r.a), BigInt(r.r));
  return out;
}
