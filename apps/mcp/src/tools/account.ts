import { calendar } from "@closari/core";
import { z } from "zod";
import type { Positions } from "../api/types.ts";
import type { ChainReader } from "../chain/reader.ts";
import { FIELD, MCP_MESSAGES, outcomeLabel, plural, RECOVERY_TEXT, WAITING } from "../copy.ts";
import { withModeOutput } from "../mode.ts";
import { fromBase, fromUnits, isoTime, usdg } from "../units.ts";
import { defineTool, nowOf, READ, type ToolOutput, zAddress } from "./define.ts";
import { openForTrading } from "./markets.ts";

type PositionsLike = Pick<Positions, "positions" | "claimable" | "deferred">;

/** Positions in markets past their halt and without a result: neither a sell nor a claim works on them now. */
const waiting = (p: PositionsLike, now: number): string => {
  const n = p.positions.filter((x) => x.state === "TRADING" && now >= x.haltTs).length;
  return n ? WAITING.positions(n) : "";
};

/** The summary and display shared by the API and the chain path. */
function positionsView(p: PositionsLike, now: number) {
  const total = p.claimable.reduce((s, c) => s + BigInt(c.amount), 0n);
  return {
    summary: `${plural(p.positions.length, "open position", "open positions")}${waiting(p, now)}; ${usdg(total)} claimable now in ${plural(p.claimable.length, "market", "markets")}.`,
    display: {
      positions: p.positions.map((x) => ({
        market: x.market,
        ticker: x.ticker,
        outcome: x.outcome,
        shares: fromBase(x.shares),
        state: x.state,
        openForTrading: openForTrading(x, now),
        haltTime: isoTime(x.haltTs),
      })),
      claimable: p.claimable.map((c) => ({ market: c.market, amount: usdg(c.amount) })),
      deferred: p.deferred.map((c) => ({ market: c.market, amount: usdg(c.amount) })),
    },
  };
}

/** D34: positions, claimable amounts, the LP block and the stake, all read at one head block. */
async function positionsFromChain(chain: ChainReader, account: `0x${string}`): Promise<ToolOutput> {
  const { head, positions } = await chain.positions(account);
  const [pool, staking] = await Promise.all([
    chain.pool(account, head),
    chain.staking(account, head),
  ]);
  const data = {
    account,
    block: Number(head.number),
    positions: positions.flatMap((p) =>
      p.shares.flatMap((s, outcome) =>
        s > 0n
          ? [
              {
                market: p.market,
                ticker: null,
                date: calendar.isoOf(Number(p.config.dayId)),
                kind: p.kindName,
                state: p.stateName,
                haltTs: Number(p.config.haltTs),
                outcome,
                shares: s.toString(),
              },
            ]
          : [],
      ),
    ),
    claimable: positions
      .filter((p) => p.claimable > 0n)
      .map((p) => ({ market: p.market, amount: p.claimable.toString() })),
    deferred: [] as { market: `0x${string}`; amount: string; block: number }[],
    lp: {
      pool: pool.pool,
      balance: pool.balance.toString(),
      decimals: pool.decimals,
      owedWithdrawal: pool.owedWithdrawal.toString(),
    },
    staking: {
      open: staking !== null,
      staking: staking?.staking ?? null,
      decimals: staking?.decimals ?? null,
      mature: (staking?.mature ?? 0n).toString(),
      pending: (staking?.pending ?? 0n).toString(),
    },
  };
  const v = positionsView(data, head.timestamp);
  // Shares in a resolved or voided market are not open positions: they are paid through claim. shares() is never
  // cleared by a claim, so a settled market with nothing claimable was claimed already or lost: it is labelled, and
  // only settled holdings with something to claim are counted.
  const claimableIn = new Set(data.claimable.map((c) => c.market));
  const open = data.positions.filter((p) => p.state === "TRADING").length;
  const settled = data.positions.filter(
    (p) => p.state !== "TRADING" && claimableIn.has(p.market),
  ).length;
  const total = positions.reduce((s, p) => s + p.claimable, 0n);
  return {
    summary: `${plural(open, "open position", "open positions")}${waiting(data, head.timestamp)}, ${plural(settled, "holding", "holdings")} in settled markets; ${usdg(total)} claimable now in ${plural(data.claimable.length, "market", "markets")}.`,
    data,
    display: {
      ...v.display,
      positions: v.display.positions.map((x, i) => {
        const p = data.positions[i] as (typeof data.positions)[number];
        return {
          ...x,
          outcomeLabel: outcomeLabel(p.kind, p.outcome),
          ...(p.state === "TRADING"
            ? {}
            : {
                claim: claimableIn.has(p.market)
                  ? RECOVERY_TEXT.settledToClaim
                  : RECOVERY_TEXT.settledNothing,
              }),
        };
      }),
      lp: {
        balance: `${fromUnits(pool.balance, pool.decimals)} LP shares`,
        owedWithdrawal: usdg(pool.owedWithdrawal),
      },
      staking: staking
        ? {
            mature: `${fromUnits(staking.mature, staking.decimals)} CLSR`,
            pending: `${fromUnits(staking.pending, staking.decimals)} CLSR`,
          }
        : { note: MCP_MESSAGES.STAKING_NOT_OPEN },
    },
    extra: { deferredNote: RECOVERY_TEXT.deferredNote },
  };
}

export const getPositions = defineTool({
  name: "closari_get_positions",
  input: z.object({ account: zAddress(FIELD.account) }),
  annotations: READ,
  run: (deps, i) =>
    withModeOutput(deps, {
      api: async () => {
        const r = await deps.api.positions(i.account);
        return { ...positionsView(r.data, nowOf(deps)), data: r.data, meta: r.meta };
      },
      chain: () => positionsFromChain(deps.chain as ChainReader, i.account),
    }),
});
export const getAccount = defineTool({
  name: "closari_get_account",
  input: z.object({ account: zAddress(FIELD.account) }),
  annotations: READ,
  async run({ api }, i) {
    const r = await api.account(i.account);
    return { summary: `Account ${i.account}.`, data: r.data, meta: r.meta };
  },
});

export const getBuilder = defineTool({
  name: "closari_get_builder",
  input: z.object({ address: zAddress(FIELD.builder) }),
  annotations: READ,
  async run({ api }, i) {
    const r = await api.builder(i.address);
    return { summary: `Builder ${i.address}.`, data: r.data, meta: r.meta };
  },
});
