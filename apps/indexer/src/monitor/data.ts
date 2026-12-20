import { housePoolAbi, iUSDGAbi, lMSRMarketAbi } from "@closari/core";
import { toAddress } from "@closari/db";
import { mapLimit, type ServiceContracts } from "@closari/service";
import { sql as dsql } from "drizzle-orm";
import type { Address, PublicClient } from "viem";
import type { IndexerCtx } from "../context.ts";
import type { BundleRow, DayVoids, MarketLive, PoolLive, VoidLoss } from "./checks.ts";

export type MonitorChain = {
  pool(): Promise<PoolLive>;
  markets(addresses: Address[]): Promise<Omit<MarketLive, "returned">[]>;
};

export function rpcMonitorChain(client: PublicClient, c: ServiceContracts): MonitorChain {
  const r = <T>(address: Address, abi: unknown, functionName: string, args: unknown[] = []) =>
    client.readContract({ address, abi, functionName, args } as never) as Promise<T>;
  return {
    async pool() {
      const [usdgBalance, freeCash, owedTotal, lpHeld, queuedShares, reserved, navInstant] =
        await Promise.all([
          r<bigint>(c.usdg, iUSDGAbi, "balanceOf", [c.pool]),
          r<bigint>(c.pool, housePoolAbi, "freeCash"),
          r<bigint>(c.pool, housePoolAbi, "owedTotal"),
          r<bigint>(c.pool, housePoolAbi, "balanceOf", [c.pool]),
          r<bigint>(c.pool, housePoolAbi, "queuedShares"),
          r<bigint>(c.pool, housePoolAbi, "reserved"),
          r<bigint>(c.pool, housePoolAbi, "navInstant"),
        ]);
      return { usdgBalance, freeCash, owedTotal, lpHeld, queuedShares, reserved, navInstant };
    },
    markets: (addresses) =>
      mapLimit(addresses, 8, async (m) => {
        const [state, cash, liability, feeEscrow, paidOut, balance] = await Promise.all([
          r<number>(m, lMSRMarketAbi, "state"),
          r<bigint>(m, lMSRMarketAbi, "cash"),
          r<bigint>(m, lMSRMarketAbi, "liability"),
          r<bigint>(m, lMSRMarketAbi, "feeEscrow"),
          r<bigint>(m, lMSRMarketAbi, "paidOut"),
          r<bigint>(c.usdg, iUSDGAbi, "balanceOf", [m]),
        ]);
        return { address: m, state: Number(state), cash, liability, feeEscrow, paidOut, balance };
      }),
  };
}

const q = async <T>(ix: IndexerCtx, s: ReturnType<typeof dsql>) =>
  (await ix.db.execute(s)) as unknown as T[];

export async function dayVoidData(ix: IndexerCtx): Promise<DayVoids[]> {
  const rows = await q<{ day_id: number; finals: string; voided: string }>(
    ix,
    dsql`select day_id, count(*) filter (where final)::text as finals,
           count(*) filter (where final and day_void <> 0)::text as voided
         from settlements where kind = 0 group by day_id
         having count(*) filter (where final) > 0 order by day_id`,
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
