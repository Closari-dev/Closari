import { calendar } from "@closari/core";
import { z } from "zod";
import { ApiError } from "../errors.ts";
import { ok, proc } from "./registry.ts";
import { zDay } from "./schemas.ts";

export const settlementsGet = proc({
  name: "settlements.get",
  kind: "query",
  method: "GET",
  path: "/settlements/:ticker/:date",
  cls: "read",
  description:
    "The settlement proof bundle of one stock and day, with its verification and every market's recomputed outcome",
  input: z.object({ ticker: z.string().min(1).max(12).describe("Stock ticker"), date: zDay }),
  async run(ctx, { ticker, date }) {
    const sql = ctx.deps.sql;
    const [r] = await sql<
      {
        bundle: Record<string, unknown> | string;
        level: number;
        verify_ok: boolean;
        recompute_ok: boolean;
        unavailable: boolean;
        built_block: string;
      }[]
    >`
      select pb.bundle, pb.level, pb.verify_ok, pb.recompute_ok, pb.unavailable, pb.built_block::text
      from proof_bundles pb join assets a on a.token = pb.token
      where upper(a.ticker) = ${ticker.toUpperCase()} and pb.day_id = ${date}`;
    if (!r) throw new ApiError("NOT_FOUND", { ticker, date: calendar.isoOf(date) });
    const bundle = (typeof r.bundle === "string" ? JSON.parse(r.bundle) : r.bundle) as Record<
      string,
      unknown
    >;
    return ok(ctx, {
      ...bundle,
      summary: {
        level: r.level,
        verifyOk: r.verify_ok,
        recomputeOk: r.recompute_ok,
        bytesUnavailable: r.unavailable,
        builtBlock: Number(r.built_block),
      },
    });
  },
});
