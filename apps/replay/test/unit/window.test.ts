import { describe, expect, test } from "bun:test";
import { calendar } from "@closari/core";
import {
  launchWindowEnd,
  rehearsalEnd,
  sessionsForWindow,
  windowEnding,
} from "../../src/window.ts";

const isos = (w: { days: { iso: string }[] }) => w.days.map((d) => d.iso);
const at = (iso: string) => calendar.sessionFor(iso) as calendar.Session;

describe("windowEnding", () => {
  test("counts full trading days back over a weekend, Thanksgiving and the early close after it", () => {
    // Nov 26 is a holiday and Nov 27 closes early, so neither is listed; Nov 21, 22, 28 and 29 are weekend days.
    const w = windowEnding("2026-12-04", 12);
    expect(isos(w)).toEqual([
      "2026-11-17",
      "2026-11-18",
      "2026-11-19",
      "2026-11-20",
      "2026-11-23",
      "2026-11-24",
      "2026-11-25",
      "2026-11-30",
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
      "2026-12-04",
    ]);
    expect(w.end).toBe("2026-12-04");
    expect(w.days.every((d) => !d.early)).toBe(true);
  });

  test("an end date that is not a full trading day ends the window at the one before it", () => {
    expect(isos(windowEnding("2026-11-27", 2))).toEqual(["2026-11-24", "2026-11-25"]); // early close
    expect(isos(windowEnding("2026-11-26", 1))).toEqual(["2026-11-25"]); // holiday
    expect(isos(windowEnding("2026-11-22", 1))).toEqual(["2026-11-20"]); // Sunday
    expect(windowEnding("2026-11-27", 2).end).toBe("2026-11-25");
  });

  test("refuses a day count that is not a positive whole number", () => {
    for (const n of [0, -1, 1.5, Number.NaN]) expect(() => windowEnding("2026-12-04", n)).toThrow();
  });

  test("throws, rather than shortening the window, when it would leave the calendar tables", () => {
    // The tables start on Monday, 2026-08-03.
    expect(windowEnding("2026-08-07", 5).days).toHaveLength(5);
    expect(() => windowEnding("2026-08-07", 6)).toThrow("before the calendar tables");
  });
});

describe("the days before core's tables", () => {
  test("Labor Day is the only holiday, and summer time ends on 2026-11-01", () => {
    expect(isos(windowEnding("2026-09-09", 4))).toEqual([
      "2026-09-03",
      "2026-09-04",
      "2026-09-08",
      "2026-09-09",
    ]);
    const [friday, monday] = windowEnding("2026-11-02", 2).days as [
      calendar.Session,
      calendar.Session,
    ];
    // 9:30 and 16:00 in New York: 13:30 and 20:00 UTC in October, 14:30 and 21:00 in November.
    expect([friday.openTs, friday.closeTs]).toEqual([
      Date.UTC(2026, 9, 30, 13, 30) / 1_000,
      Date.UTC(2026, 9, 30, 20) / 1_000,
    ]);
    expect(monday).toEqual(at("2026-11-02"));
    // October has 22 trading days, and the 95 up to 2026-12-23 begin on 2026-08-10.
    expect(windowEnding("2026-10-31", 22).days[0]?.iso).toBe("2026-10-01");
    expect(windowEnding("2026-12-23", 95).days[0]?.iso).toBe("2026-08-10");
  });
});

describe("launchWindowEnd", () => {
  test("is 7 days before the launch date", () => {
    expect(launchWindowEnd("2027-01-19")).toBe("2027-01-12");
    expect(launchWindowEnd("2027-03-02")).toBe("2027-02-23"); // across a month end
  });

  test("steps back to a listed day when 7 days before is not one", () => {
    expect(launchWindowEnd("2027-01-08")).toBe("2026-12-31"); // Jan 1 is a holiday
    expect(launchWindowEnd("2026-12-31")).toBe("2026-12-23"); // Dec 24 closes early
    expect(launchWindowEnd("2027-01-24")).toBe("2027-01-15"); // Sunday Jan 17, then Saturday
  });

  test("is always a day a window can end on", () => {
    for (const launch of ["2026-12-31", "2027-01-08", "2027-01-19", "2027-01-24"]) {
      const end = launchWindowEnd(launch);
      expect(windowEnding(end, 1).end).toBe(end);
    }
  });
});

describe("rehearsalEnd", () => {
  const { closeTs } = at("2026-12-04");

  test("a day counts as closed once its settle window has passed, so no result can still change", () => {
    // settleClose is accepted until closeTs + 7,200; voidExpired from the next second.
    expect(rehearsalEnd(closeTs + 7_201)).toBe("2026-12-04");
    expect(rehearsalEnd(closeTs + 7_200)).toBe("2026-12-03");
    expect(rehearsalEnd(closeTs + 1)).toBe("2026-12-03");
    expect(rehearsalEnd(closeTs - 1)).toBe("2026-12-03");
  });

  test("skips weekends, holidays and early closes", () => {
    expect(rehearsalEnd(closeTs + 2 * 86_400)).toBe("2026-12-04"); // Sunday
    expect(rehearsalEnd(at("2026-11-27").closeTs + 40_000)).toBe("2026-11-25");
  });

  test("uses the New York date's session, not the UTC date", () => {
    // 03:00 UTC on Dec 5 is still Friday Dec 4 in New York; Dec 4's window ended at 23:00 UTC.
    expect(rehearsalEnd(Date.UTC(2026, 11, 5, 3) / 1000)).toBe("2026-12-04");
  });
});

describe("sessionsForWindow", () => {
  test("lists every session from three before the window, and marks the days that get markets", () => {
    const rows = sessionsForWindow(windowEnding("2026-12-04", 12));
    expect(rows.slice(0, 4).map((s) => [s.iso, s.listed])).toEqual([
      ["2026-11-12", false],
      ["2026-11-13", false],
      ["2026-11-16", false],
      ["2026-11-17", true],
    ]);
    // The early close stays in the list, unlisted: the day after it cannot take a stored close as its reference.
    expect(rows.filter((s) => s.early).map((s) => [s.iso, s.listed])).toEqual([
      ["2026-11-27", false],
    ]);
    expect(rows.filter((s) => s.listed)).toHaveLength(12);
    expect(rows.at(-1)?.iso).toBe("2026-12-04");
  });
});
