// Whether the pool takes a deposit now, as HousePool decides it: closed (a cap of 0, or nobody holds shares yet), frozen (a
// traded market is open and its freeze has started), full (the pool is worth its cap), or open. The team's address is
// bound by the freeze only.
import { poolCopy, poolMath, settlement } from "@closari/core";
import type { Sql } from "@closari/db";
import type { PoolLiveRead } from "../chain.ts";

export type DepositStatus = "open" | "closed" | "full" | "frozen";
export type DepositState = {
  status: DepositStatus | null;
  cap: bigint | null;
  /** The most that somebody other than the team can deposit now by the cap, whatever the freeze. */
  room: bigint | null;
  freezeFrom: number | null;
  /** The earliest end of that freeze: the last traded market is swept some minutes after its day's settlement opens. */
  reopensAfter: number | null;
};

export const isFrozen = (p: Pick<PoolLiveRead, "freezeFrom">, now: number): boolean =>
  p.freezeFrom !== null && now >= p.freezeFrom;

/** `now`: the time of the chain, which is what the contract compares with. */
export async function depositState(
  sql: Sql,
  p: Pick<PoolLiveRead, "depositCap" | "freezeFrom" | "navDeposit" | "totalSupply">,
  now: number,
): Promise<DepositState> {
  const { depositCap: cap, freezeFrom } = p;
  const room = cap === null ? null : cap > p.navDeposit ? cap - p.navDeposit : 0n;
  let status: DepositState["status"] = "open";
  if (cap === null) status = null;
  else if (cap === 0n || p.totalSupply <= poolMath.DEAD_SHARES) status = "closed";
  else if (isFrozen(p, now)) status = "frozen";
  else if (room === 0n) status = "full";
  let reopensAfter: number | null = null;
  if (freezeFrom !== null) {
    const [last] = await sql<{ close: string | null }[]>`
      select extract(epoch from max(close_ts))::text as close from markets m
      where not swept and exists (select 1 from trades t where t.market = m.address)`;
    if (last?.close) reopensAfter = Number(last.close) + settlement.SETTLE_DELAY;
  }
  return { status, cap, room, freezeFrom, reopensAfter };
}

/** The disclosure with the figures in force. */
export const disclosureNow = (
  p: Pick<PoolLiveRead, "limits" | "reservedCapBps" | "exitFeeCapBps" | "minRequest">,
  budget: bigint | null,
  delaySeconds: number | null,
): poolCopy.PoolDisclosure =>
  poolCopy.poolDisclosure({
    dayBudget: budget,
    maxReservedBps: p.limits.maxReservedBps,
    delaySeconds,
    exitFeeCapBps: p.exitFeeCapBps,
    reservedCapBps: p.reservedCapBps,
    minRequest: p.minRequest,
  });

/** What the markets of one day can use of the pool, by the settings that count for the next listing: for each listed stock
 *  one budget a strike, and one for the range when there is one. Null while no template or stock is known. */
export async function dayBudget(sql: Sql): Promise<bigint | null> {
  const [t] = await sql<{ strikes: string; edges: string }[]>`
    select jsonb_array_length(args->'strikeBps')::text as strikes, jsonb_array_length(args->'edgeBps')::text as edges
    from config_events where kind = 'TemplateSet' order by block desc, log_index desc limit 1`;
  const [a] = await sql<{ above: string | null; range: string | null }[]>`
    select sum(budget_above)::text as above, sum(budget_range)::text as range from assets where listed`;
  if (!t || !a?.above || !a.range) return null;
  return BigInt(t.strikes) * BigInt(a.above) + (Number(t.edges) > 0 ? BigInt(a.range) : 0n);
}
