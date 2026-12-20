import { housePoolAbi, iUSDGAbi, lMSRMarketAbi } from "@closari/core";
import { toAddress } from "@closari/db";
import { mapLimit, type ServiceContracts } from "@closari/service";
import { sql as dsql } from "drizzle-orm";
import type { Address, PublicClient } from "viem";
import type { IndexerCtx } from "../context.ts";
import type { BundleRow, DayVoids, MarketLive, PoolLive, VoidLoss } from "./checks.ts";

/** Every read is pinned to `block` (the indexer's cursor): one block's state, the one the database holds. */
export type MonitorChain = {
  pool(block: bigint): Promise<PoolLive>;
  markets(addresses: Address[], block: bigint): Promise<Omit<MarketLive, "returned">[]>;
  /** Both RPC heads; absent in stubs (the indexer's last tick is used). */
  heads?(): Promise<{ primary: bigint; secondary: bigint | null; secondaryDown: boolean }>;
};

export function rpcMonitorChain(
  client: PublicClient,
  c: ServiceContracts,
  client2?: PublicClient,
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
    async heads() {
      const primary = await client.getBlockNumber({ cacheTime: 0 });
      const secondary = client2
        ? await client2.getBlockNumber({ cacheTime: 0 }).catch(() => null)
        : null;
      return { primary, secondary, secondaryDown: client2 !== undefined && secondary === null };
    },
    async pool(block) {
      const [usdgBalance, freeCash, owedTotal, lpHeld, queuedShares, reserved, navInstant] =
        await Promise.all([
          r<bigint>(block, c.usdg, iUSDGAbi, "balanceOf", [c.pool]),
          r<bigint>(block, c.pool, housePoolAbi, "freeCash"),
          r<bigint>(block, c.pool, housePoolAbi, "owedTotal"),
          r<bigint>(block, c.pool, housePoolAbi, "balanceOf", [c.pool]),
          r<bigint>(block, c.pool, housePoolAbi, "queuedShares"),
          r<bigint>(block, c.pool, housePoolAbi, "reserved"),
          r<bigint>(block, c.pool, housePoolAbi, "navInstant"),
        ]);
      return { usdgBalance, freeCash, owedTotal, lpHeld, queuedShares, reserved, navInstant };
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
 *  the bell plus 30 minutes (`now`, unix seconds): a day half settled would read as a low void rate. */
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

/** Every stored bundle, complete or not: `ok` is the verifier's verdict, `recompute_ok` is null for an incomplete one. */
export async function bundleData(ix: IndexerCtx): Promise<BundleRow[]> {
  const rows = await q<{
    token: Buffer;
    day_id: number;
    level: number;
    verify_ok: boolean;
    recompute_ok: boolean | null;
    unavailable: boolean;
  }>(
    ix,
    dsql`select token, day_id, level, verify_ok, recompute_ok, unavailable from proof_bundles`,
  );
  return rows.map((r) => ({
    token: toAddress(r.token),
    dayId: r.day_id,
    level: r.level,
    ok: r.verify_ok,
    recomputeOk: r.recompute_ok,
    unavailable: r.unavailable,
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
