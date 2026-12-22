import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { calendar, KILL_CRITERIA } from "@closari/core";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { createApp } from "../../src/app.ts";
import { call, testDeps } from "../support.ts";

type Stats = {
  thresholds: { metric: string; offsetDays: number; threshold: number | string }[];
  activeMarketsByDay: { date: string; active: number }[];
  safety: {
    dayVoidRate: { date: string; rate: number }[];
    threeDayRule: boolean;
    voidLossWindows: { from: string; budget: string; loss: string; over25: boolean }[];
  };
};

const DAY1 = calendar.dayIdOf("2026-12-07"); // a Monday: five trading days follow each other
const TS = "2026-12-07T20:00:00Z";

/** Rows on the exact boundary of each rule of the table: a unit slip (percent for rate, > for ≥) changes the answer. */
describe.skipIf(noPg())("stats against the kill-criteria table (D43)", () => {
  let t: TestDb;
  const stats = async (): Promise<Stats> => {
    const app = createApp(
      testDeps(t.sql, { now: () => Date.parse("2026-12-11T22:00:00Z") / 1_000 }),
    );
    const r = await call(app, "/v1/stats");
    expect(r.status).toBe(200);
    return ((await r.json()) as { data: Stats }).data;
  };
  /** A market of day DAY1 + `day`; `returned` set means voided and swept. */
  const market = (id: number, day: number, budget: string, returned: string | null) => t.sql`
    insert into markets (address, block, block_hash, tx, log_index, ts, token, day_id, slot, kind, n, edges_price8, b_wad,
      budget, multiplier, prior_wad, base_fee_bps, ramp_max_bps, created_ts, open_ts, halt_ts, close_ts, state, swept, swept_to_pool)
    values (decode(lpad(to_hex(${id}::int), 40, '0'), 'hex'), 1, decode(repeat('00', 32), 'hex'),
      decode(lpad(to_hex(${id}::int), 64, '0'), 'hex'), 0, ${TS}, decode(repeat('aa', 20), 'hex'), ${DAY1 + day},
      ${id % 100}, 0, 2, '["1"]'::jsonb, 1, ${budget}, 1, '["1","1"]'::jsonb, 50, 250, ${TS}, ${TS}, ${TS}, ${TS},
      ${returned === null ? 0 : 2}, ${returned !== null}, ${returned})`;
  const trades = (id: number, count: number, gross: string) => t.sql`
    insert into trades (ts, block, block_hash, tx, log_index, market, owner, outcome, is_buy, shares, gross, fee, prices_wad)
    select ${TS}::timestamptz, 1, decode(repeat('00', 32), 'hex'), decode(lpad(to_hex(${id}::int), 64, '0'), 'hex'), i,
      decode(lpad(to_hex(${id}::int), 40, '0'), 'hex'), decode(repeat('bb', 20), 'hex'), 0, true, 1, ${gross}, 0, '["1","1"]'::jsonb
    from generate_series(1, ${count}::int) i`;
  /** `finals` final token-days on day DAY1 + `day`, of which `voided` voided. */
  const settled = async (day: number, finals: number, voided: number) => {
    await t.sql`delete from settlements where day_id = ${DAY1 + day}`;
    await t.sql`insert into settlements (token, day_id, kind, day_void, final)
      select decode(lpad(to_hex(i), 40, '0'), 'hex'), ${DAY1 + day}, 0, case when i <= ${voided}::int then 1 else 0 end, true
      from generate_series(1, ${finals}::int) i`;
  };

  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("the thresholds are the table's", async () => {
    const s = await stats();
    expect(
      s.thresholds.map(({ metric, offsetDays, threshold }) => ({ metric, offsetDays, threshold })),
    ).toEqual([...KILL_CRITERIA.thresholds]);
  });

  test("active: 10 trades or 1,000 USDG; 9 trades just under it are not", async () => {
    await market(1, 0, "2000000000", null);
    await trades(1, 10, "1");
    await market(2, 0, "2000000000", null);
    await trades(2, 9, "111111111"); // 999.999999 USDG
    await market(3, 0, "2000000000", null);
    await trades(3, 1, "1000000000");
    expect((await stats()).activeMarketsByDay).toEqual([{ date: "2026-12-07", active: 2 }]);
  });

  test("day voids: exactly 10% on 3 days is not above; one more void on each day is; 2 days are not enough", async () => {
    for (const d of [0, 1, 2]) await settled(d, 10, 1);
    expect((await stats()).safety.threeDayRule).toBe(false);
    for (const d of [0, 1, 2]) await settled(d, 10, 2);
    expect((await stats()).safety.threeDayRule).toBe(true);
    await settled(1, 10, 1);
    expect((await stats()).safety.threeDayRule).toBe(false);
    await t.sql`delete from settlements where day_id = ${DAY1}`;
    await settled(1, 10, 2);
    expect((await stats()).safety.threeDayRule).toBe(false);
  });

  test("void loss: exactly 25% of the budgets over 5 days is not above; one base unit more is", async () => {
    for (const d of [0, 1, 2, 3, 4]) await market(10 + d, d, "1000000000", "750000000");
    const at = (await stats()).safety.voidLossWindows;
    expect(at).toEqual([
      { from: "2026-12-07", budget: "5000000000", loss: "1250000000", over25: false },
    ]);
    await t.sql`update markets set swept_to_pool = 749999999 where day_id = ${DAY1 + 4} and swept`;
    expect((await stats()).safety.voidLossWindows[0]?.over25).toBe(true);
    // A sixth day opens a second window: each covers five days.
    await market(20, 5, "1000000000", "1000000000");
    expect((await stats()).safety.voidLossWindows.map((w) => [w.from, w.budget])).toEqual([
      ["2026-12-07", "5000000000"],
      ["2026-12-08", "5000000000"],
    ]);
  });
});
