// Whole weeks on a chain that follows the launch (week.ts): on a healthy one nobody is paged, and nobody is warned.
import { expect, test } from "bun:test";
import { calendar } from "@closari/core";
import { runWeek } from "./week.ts";

const at = (iso: string) => Math.floor(Date.parse(iso) / 1_000);
// For nine markets on a pool that may reserve half of its size. The small launch has the value of production.env.example.
const env = { RESERVED_ALERT_BPS: "4500" };

test("Thanksgiving: a holiday, an early close that is not listed, a weekend and four settled days", async () => {
  const r = await runWeek({
    from: at("2026-11-24T16:20:00-05:00"),
    to: at("2026-12-02T18:00:00-05:00"),
    env,
  });
  expect(r.alerts).toEqual([]);
  expect([r.failedTicks, r.notSwept.length, r.unpaidClaims]).toEqual([0, 9, 0]);
  expect(r.calls.settleClose).toBe(12);
  expect(r.earlyCloseLines.length).toBeGreaterThan(0);
}, 900_000);

test("the launch: the switch on Sunday, before the feeds write again, and the opening two days", async () => {
  const day = calendar.dayIdOf("2026-12-28");
  const reopens = calendar.etToUtcSeconds("2026-12-27", 20, 0);
  const last = calendar.etToUtcSeconds("2026-12-24", 19, 30);
  const r = await runWeek({
    from: at("2026-12-27T10:00:00-05:00"),
    to: at("2026-12-29T18:00:00-05:00"),
    env,
    // Nothing between the evening of the 24th and Sunday 20:00 ET, then a round a few minutes after the hour.
    feed: (t) => (t < reopens + 240 ? last : t - 100),
  });
  expect(r.alerts).toEqual([]);
  const waits = r.lines.filter((l) => String(l.msg).startsWith("the feeds rest"));
  expect(waits.map((l) => l.dayId)).toEqual([day]);
  // Listed within a quarter of an hour after the feeds wrote again.
  const listed = r.lines.find(
    (l) => l.msg === "listDay sent" || (/listDay/.test(String(l.msg)) && l.hash),
  );
  expect(listed?.at).toBeLessThan(reopens + 240 + 900);
  expect(r.calls.listDay).toBe(9);
}, 900_000);

test("the small launch: one market of 3 USDC a stock, 100 USDC and 0.003 ETH, for two weeks", async () => {
  const small = {
    from: at("2026-12-27T10:00:00-05:00"),
    to: at("2027-01-08T20:30:00-05:00"),
    size: { perStock: 1, budget: 3, wallet: 3_000_000_000_000_000n, reservedBps: 2_000 },
    nav: 100,
    env: {
      RESERVED_ALERT_BPS: "1800",
      MIN_BALANCE_WEI: "500000000000000",
      BOUNTY_CLAIM_MIN: "500000",
    },
  };
  // Every stock's market ties once: that is normal, and nobody is told.
  const r = await runWeek({ ...small, ties: (dayId, stock) => dayId % 5 === stock });
  expect(r.alerts).toEqual([]);
  expect(r.lines.filter((l) => /tie band/.test(String(l.msg))).length).toBeGreaterThan(2);
  expect([r.failedTicks, r.unpaidClaims]).toEqual([0, 0]);
  const days = (r.calls.settleClose ?? 0) / 3;
  expect(days).toBe(9);
  expect(r.calls.sweep).toBe(27);
  expect(r.ethSpent / days).toBeLessThan(0.0003);

  // At 3 USDC a market the pool needs 60 USDC. One that falls below is named in the evening, critical, before the next day.
  const poor = await runWeek({ ...small, to: at("2026-12-30T20:30:00-05:00"), loss: 7 });
  expect(poor.nav).toBeLessThan(60);
  expect(poor.alerts.some((a) => a.startsWith("critical") && a.includes("poolTooSmall"))).toBe(
    true,
  );
}, 900_000);
