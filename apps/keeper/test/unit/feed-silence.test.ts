import { expect, test } from "bun:test";
import { nextSession, silenceOf } from "../../scripts/feed-silence.ts";

const at = (iso: string) => Math.floor(Date.parse(iso) / 1_000);
const round = (iso: string, price = 200) => ({
  answer: BigInt(price * 1e8),
  updatedAt: at(iso),
});
const silent = (last: string, now: string) => silenceOf("NVDA", round(last), at(now)).silent;

test("the limit is 15:45 ET of the last session, to the second", () => {
  const now = "2026-12-29T07:00:00-05:00";
  expect(silent("2026-12-28T15:44:59-05:00", now)).toBe(true);
  expect(silent("2026-12-28T15:45:00-05:00", now)).toBe(false);
  expect(silent("2026-12-29T05:00:00-05:00", now)).toBe(false);
});

test("a weekend, a holiday and an early close: the last session counts, not yesterday", () => {
  // Monday morning, or Sunday evening: Friday's bell.
  for (const now of ["2027-01-11T07:00:00-05:00", "2027-01-10T20:30:00-05:00"]) {
    expect(silent("2027-01-08T18:00:00-05:00", now)).toBe(false);
    expect(silent("2027-01-08T15:00:00-05:00", now)).toBe(true);
  }
  // Monday 28 December follows the early close of the 24th at 13:00: 12:45 is the limit.
  expect(silent("2026-12-24T12:50:00-05:00", "2026-12-28T07:00:00-05:00")).toBe(false);
  expect(silent("2026-12-24T12:40:00-05:00", "2026-12-28T07:00:00-05:00")).toBe(true);
});

test("the evening after a bell looks at the next day already; during the session nothing is left to trade today", () => {
  expect(nextSession(at("2026-12-28T17:00:00-05:00"))?.iso).toBe("2026-12-29");
  expect(nextSession(at("2026-12-29T09:29:59-05:00"))?.iso).toBe("2026-12-29");
  expect(nextSession(at("2026-12-29T10:00:00-05:00"))?.iso).toBe("2026-12-30");
});

test("a silent one names the prices from which on the feed should have written", () => {
  const { line } = silenceOf(
    "NVDA",
    round("2026-12-28T15:00:00-05:00"),
    at("2026-12-29T07:00:00-05:00"),
  );
  expect(line).toContain("SILENT  NVDA: last round Mon 15:00 ET, 200.00");
  expect(line).toContain("below 199.00 or above 201.00");
});
