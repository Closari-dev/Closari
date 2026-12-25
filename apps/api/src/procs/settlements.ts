import { calendar } from "@closari/core";
import { z } from "zod";
import { ApiError } from "../errors.ts";
import { stockAddresses } from "./encode.ts";
import { ok, proc } from "./registry.ts";
import { zDay } from "./schemas.ts";

export const settlementsGet = proc({
  name: "settlements.get",
  kind: "query",
  method: "GET",
  path: "/settlements/:ticker/:date",
  cls: "read",
  description:
    "The settlement record of one stock and day: its Chainlink round evidence, the verification and every market's recomputed outcome",
  input: z.object({ ticker: z.string().min(1).max(12).describe("Stock ticker"), date: zDay }),
  async run(ctx, { ticker, date }) {
    const sql = ctx.deps.sql;
    const [r] = await sql<
      {
        token: Buffer;
        stock_token: Buffer | null;
        bundle: Record<string, unknown> | string;
        level: number;
        verify_ok: boolean;
        recompute_ok: boolean | null;
        rpc: string;
        built_block: string;
      }[]
    >`
      select pb.token, a.stock_token, pb.bundle, pb.level, pb.verify_ok, pb.recompute_ok, pb.rpc, pb.built_block::text
      from proof_bundles pb join assets a on a.token = pb.token
      where upper(a.ticker) = ${ticker.toUpperCase()} and pb.day_id = ${date}`;
    if (!r) throw new ApiError("NOT_FOUND", { ticker, date: calendar.isoOf(date) });
    const bundle = (typeof r.bundle === "string" ? JSON.parse(r.bundle) : r.bundle) as Record<
      string,
      unknown
    >;
    return ok(ctx, {
      ...bundle,
      ...stockAddresses(r.token, r.stock_token),
      summary: {
        level: r.level,
        verifyOk: r.verify_ok,
        recomputeOk: r.recompute_ok,
        builtBlock: Number(r.built_block),
        rpc: r.rpc,
      },
    });
  },
});
