// Whole weeks on a chain that follows the launch (week.ts): on a healthy one nobody is paged, and nobody is warned.
import { expect, test } from "bun:test";
import { calendar } from "@closari/core";
import { runWeek } from "./week.ts";

const at = (iso: string) => Math.floor(Date.parse(iso) / 1_000);
const env = { RESERVED_ALERT_BPS: "4500" }; // as in production.env.example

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
}, 300_000);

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
}, 300_000);
