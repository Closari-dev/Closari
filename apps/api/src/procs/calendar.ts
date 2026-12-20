import { calendar } from "@closari/core";
import { z } from "zod";
import { enc } from "../envelope.ts";
import { ApiError } from "../errors.ts";
import { ok, proc } from "./registry.ts";
import { zDay } from "./schemas.ts";

const reference = (dayId: number) => {
  try {
    return calendar.sessionFor(calendar.isoOf(dayId));
  } catch {
    return undefined; // outside the core tables
  }
};

export const calendarRange = proc({
  name: "calendar.range",
  kind: "query",
  method: "GET",
  path: "/calendar",
  cls: "read",
  description:
    "Sessions on chain and in the reference table, early closes, skips and listing state per day",
  input: z.object({ from: zDay, to: zDay }),
  async run(ctx, { from, to }) {
    if (to < from || to - from > 400)
      throw new ApiError("BAD_REQUEST", { field: "to", issue: "at most 400 days after from" });
    const sql = ctx.deps.sql;
    const days = await sql<
      {
        day_id: number;
        open_ts: string | null;
        close_ts: string | null;
        early_close: boolean;
        onchain: boolean;
        skipped: string[];
        listed: boolean;
      }[]
    >`select day_id, open_ts, close_ts, early_close, onchain, skipped, listed from calendar_days where day_id between ${from} and ${to}`;
    const listed = await sql<{ day_id: number; tokens: string }[]>`
      select day_id, count(*)::text as tokens from listings where day_id between ${from} and ${to} group by day_id`;
    const byDay = new Map(days.map((d) => [d.day_id, d]));
    const tokens = new Map(listed.map((l) => [l.day_id, Number(l.tokens)]));
    const out = [];
    for (let d = from; d <= to; d++) {
      const row = byDay.get(d);
      const ref = reference(d);
      const onchain = row?.onchain
        ? {
            openTs: enc.ts(row.open_ts),
            closeTs: enc.ts(row.close_ts),
            earlyClose: row.early_close,
          }
        : null;
      const refSession = ref
        ? { openTs: ref.openTs, closeTs: ref.closeTs, earlyClose: ref.early }
        : null;
      out.push({
        date: calendar.isoOf(d),
        dayId: d,
        onchain,
        reference: ref === undefined ? "UNCOVERED" : refSession,
        matches: ref === undefined ? null : JSON.stringify(onchain) === JSON.stringify(refSession),
        skipped: row?.skipped ?? [],
        listing: {
          state: (tokens.get(d) ?? 0) > 0 ? "LISTED" : "NOT_LISTED",
          tokens: tokens.get(d) ?? 0,
        },
      });
    }
    return ok(ctx, out);
  },
});
