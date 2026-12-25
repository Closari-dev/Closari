import { schema } from "@closari/db";
import type { PageCtx } from "../context.ts";
import type { Decoded } from "../decode.ts";
import type { Handler } from "./index.ts";
import { argsOf, base } from "./util.ts";

type Row = Partial<typeof schema.poolEvents.$inferInsert>;

const poolEvent = (
  kind: string,
  row: (ev: Decoded, pc: PageCtx) => Promise<Row> | Row,
  prefetch?: Handler["prefetch"],
): Handler => ({
  prefetch,
  async apply(ev, pc, tx) {
    const r = await row(ev, pc);
    await tx
      .insert(schema.poolEvents)
      .values({ ...base(ev, pc), kind, ...r })
      .onConflictDoNothing();
    pc.touched.poolBlocks.add(ev.block);
    if (r.requestId !== undefined && r.requestId !== null) pc.touched.requests.add(r.requestId);
    if (r.market) pc.touched.markets.add(r.market);
  },
});

export const POOL_HANDLERS: Record<string, Handler> = {
  "pool.Deposit": poolEvent("deposit", (ev) => {
    const a = argsOf(ev);
    return {
      account: a.addr("from"),
      receiver: a.addr("receiver"),
      assets: a.big("assets"),
      shares: a.big("shares"),
    };
  }),
  "pool.WithdrawInstant": poolEvent("withdrawInstant", (ev) => {
    const a = argsOf(ev);
    return {
      account: a.addr("owner"),
      receiver: a.addr("receiver"),
      shares: a.big("shares"),
      assets: a.big("assets"),
      exitFee: a.big("exitFee"),
    };
  }),
  "pool.WithdrawQueued": poolEvent(
    "withdrawQueued",
    async (ev, pc) => {
      const a = argsOf(ev);
      const r = await pc.reader.request(a.big("id"), BigInt(ev.block));
      if (!r.available)
        pc.findings.push({
          code: "readUnavailable",
          key: `readUnavailable:request:${ev.tx}:${ev.logIndex}`,
          msg: "requests(id) returned no data for a queued withdrawal: the row is stored flagged, without receiver and time",
          detail: { id: a.big("id"), block: ev.block },
        });
      return {
        account: a.addr("owner"),
        shares: a.big("shares"),
        requestId: a.big("id"),
        receiver: r.receiver,
        requestedAt: r.requestedAt === null ? null : new Date(r.requestedAt * 1_000),
        readsUnavailable: !r.available,
      };
    },
    async (ev, pc) => {
      await pc.reader.request(argsOf(ev).big("id"), BigInt(ev.block));
    },
  ),
  "pool.WithdrawProcessed": poolEvent("withdrawProcessed", (ev) => {
    const a = argsOf(ev);
    return { requestId: a.big("id"), assets: a.big("assets") };
  }),
  "pool.Allocated": poolEvent("allocated", (ev) => {
    const a = argsOf(ev);
    return { market: a.addr("market"), budget: a.big("budget") };
  }),
  "pool.Swept": poolEvent("swept", (ev) => {
    const a = argsOf(ev);
    return { market: a.addr("market"), budget: a.big("budget"), assets: a.big("returned") };
  }),
  "pool.WithdrawDeferred": poolEvent("withdrawDeferred", (ev) => {
    const a = argsOf(ev);
    return { receiver: a.addr("receiver"), assets: a.big("assets") };
  }),
  /** USDC that came by a plain transfer and now counts: no account and no shares belong to it. */
  "pool.TransferBooked": poolEvent("transferBooked", (ev) => ({
    assets: argsOf(ev).big("amount"),
  })),
  "pool.WithdrawClaimed": poolEvent("withdrawClaimed", (ev) => {
    const a = argsOf(ev);
    return { receiver: a.addr("receiver"), assets: a.big("assets") };
  }),
};
