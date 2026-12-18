import { describe, expect, test } from "bun:test";
import {
  fitsWindow,
  type Hex,
  type PriceUpdate,
  selectTier,
  Tier,
  tierWindow,
} from "../src/index.ts";

const ID = `0x${"ab".repeat(32)}` as Hex;
const C = 1_795_640_400; // a bell second
const O = 1_795_617_000; // an opening second

function upd(publishTime: number, prevPublishTime: number): PriceUpdate {
  return {
    updateData: ["0x01"],
    price: 18_812_000_000n,
    conf: 9_000_000n,
    expo: -8,
    publishTime,
    prevPublishTime,
  };
}

/** A fake Hermes: the first update at or after ts, from a sorted list of publish times. */
function fake(times: number[]) {
  const calls: number[] = [];
  return {
    calls,
    async fetchUpdateAt(_id: Hex, ts: number) {
      calls.push(ts);
      const i = times.findIndex((t) => t >= ts);
      if (i < 0) return null;
      return upd(
        times[i] as number,
        i === 0 ? (times[0] as number) - 100 : (times[i - 1] as number),
      );
    },
  };
}

describe("tier windows", () => {
  test("close and open windows match the oracle", () => {
    expect(tierWindow("close", C, Tier.A)).toEqual({ lo: C, hi: C });
    expect(tierWindow("close", C, Tier.B)).toEqual({ lo: C - 5, hi: C });
    expect(tierWindow("close", C, Tier.C)).toEqual({ lo: C - 60, hi: C });
    expect(tierWindow("open", O, Tier.A)).toEqual({ lo: O, hi: O });
    expect(tierWindow("open", O, Tier.B)).toEqual({ lo: O, hi: O + 5 });
    expect(tierWindow("open", O, Tier.C)).toEqual({ lo: O, hi: O + 60 });
  });

  test("fitsWindow needs the first update at or after lo", () => {
    expect(fitsWindow(upd(C, C - 1), { lo: C, hi: C })).toBe(true);
    expect(fitsWindow(upd(C, C), { lo: C, hi: C })).toBe(false); // an earlier update in the window
    expect(fitsWindow(upd(C + 1, C - 1), { lo: C, hi: C })).toBe(false);
    expect(fitsWindow(upd(C - 2, -1), { lo: C - 5, hi: C })).toBe(true); // prev unknown: let the chain decide
  });
});

describe("selectTier", () => {
  test("close: tier A when an update lands in the bell second", async () => {
    const f = fake([C - 3, C, C + 1]);
    const r = await selectTier(f, ID, "close", C);
    expect(r?.tier).toBe(Tier.A);
    expect(r?.update.publishTime).toBe(C);
  });

  test("close: tier B when the bell second has none", async () => {
    const f = fake([C - 20, C - 3, C + 1]);
    const r = await selectTier(f, ID, "close", C);
    expect(r?.tier).toBe(Tier.B);
    expect(r?.update.publishTime).toBe(C - 3);
  });

  test("close: tier C only", async () => {
    const f = fake([C - 70, C - 30, C + 2]);
    expect((await selectTier(f, ID, "close", C))?.tier).toBe(Tier.C);
  });

  test("close: nothing in any window", async () => {
    expect(await selectTier(fake([C - 100, C + 5]), ID, "close", C)).toBeNull();
    expect(await selectTier(fake([]), ID, "close", C)).toBeNull();
  });

  test("minTier stops early: only a higher tier than the stored one is useful", async () => {
    const f = fake([C - 3, C + 1]);
    expect(await selectTier(f, ID, "close", C, Tier.A)).toBeNull();
    expect(f.calls).toEqual([C]);
  });

  test("open: one fetch serves all three tiers", async () => {
    const f = fake([O - 1, O + 3]);
    const r = await selectTier(f, ID, "open", O);
    expect(r?.tier).toBe(Tier.B);
    expect(f.calls).toEqual([O]);
  });
});
