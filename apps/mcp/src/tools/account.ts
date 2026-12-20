import { z } from "zod";
import { FIELD, plural } from "../copy.ts";
import { fromBase, isoTime, usdg } from "../units.ts";
import { defineTool, READ, zAddress } from "./define.ts";

export const getPositions = defineTool({
  name: "closari_get_positions",
  input: z.object({ account: zAddress(FIELD.account) }),
  annotations: READ,
  async run({ api }, i) {
    const r = await api.positions(i.account);
    const p = r.data;
    const total = p.claimable.reduce((s, c) => s + BigInt(c.amount), 0n);
    return {
      summary: `${plural(p.positions.length, "open position", "open positions")}; ${usdg(total)} claimable now in ${plural(p.claimable.length, "market", "markets")}.`,
      data: p,
      meta: r.meta,
      display: {
        positions: p.positions.map((x) => ({
          market: x.market,
          ticker: x.ticker,
          outcome: x.outcome,
          shares: fromBase(x.shares),
          state: x.state,
          haltTime: isoTime(x.haltTs),
        })),
        claimable: p.claimable.map((c) => ({ market: c.market, amount: usdg(c.amount) })),
        deferred: p.deferred.map((c) => ({ market: c.market, amount: usdg(c.amount) })),
      },
    };
  },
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
