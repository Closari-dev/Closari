import { describe, expect, test } from "bun:test";
import { dayWindow, type Session } from "../../src/snapshot.ts";

// Wed 2026-11-25 (20782), Fri 2026-11-27 early close (20784), Mon 2026-11-30 (20787); Thu 26 is a holiday.
const wed = { dayId: 20782, openTs: 1_795_617_000, closeTs: 1_795_640_400 };
const fri = { dayId: 20784, openTs: 1_795_789_800, closeTs: 1_795_802_400 };
const mon = { dayId: 20787, openTs: 1_796_049_000, closeTs: 1_796_072_400 };
const tue = { dayId: 20781, openTs: 1_795_530_600, closeTs: 1_795_554_000 };
const all: Session[] = [tue, wed, fri, mon];

describe("dayWindow", () => {
  test("Wednesday 07:00 ET: Tuesday is past; Wednesday, Friday and Monday are listing candidates", () => {
    const now = 1_795_608_000;
    const w = dayWindow(all, now);
    expect(w.past.map((d) => d.dayId)).toEqual([20781]);
    expect(w.future.map((d) => [d.dayId, d.prevCloseTs])).toEqual([
      [20782, tue.closeTs],
      [20784, wed.closeTs],
      [20787, fri.closeTs],
    ]);
  });

  test("a day stops being a listing candidate an hour before its session opens", () => {
    expect(dayWindow(all, wed.openTs - 3_601).future.map((d) => d.dayId)).toEqual([
      20782, 20784, 20787,
    ]);
    const w = dayWindow(all, wed.openTs - 3_600);
    expect(w.future.map((d) => d.dayId)).toEqual([20784, 20787]);
    expect(w.past.map((d) => d.dayId)).toEqual([20781, 20782]);
  });

  test("Wednesday evening: Wednesday is past and no longer listable", () => {
    const now = wed.closeTs + 600;
    const w = dayWindow(all, now);
    expect(w.past.map((d) => d.dayId)).toEqual([20781, 20782]);
    expect(w.future.map((d) => d.dayId)).toEqual([20784, 20787]);
  });

  test("lookback keeps the last N past sessions; the first session has no previous close", () => {
    const w = dayWindow(all, mon.closeTs + 1, 2);
    expect(w.past.map((d) => d.dayId)).toEqual([20784, 20787]);
    expect(dayWindow([mon], mon.openTs - 7_200).future[0]?.prevCloseTs).toBe(0);
  });
});
