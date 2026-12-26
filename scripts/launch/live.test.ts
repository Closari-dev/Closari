// What the probe of the real chain gets from a manifest, and what counts as a fault. The probe itself needs a build and Base.
import { expect, test } from "bun:test";
import { expectedEnd, madeUpDay, STALE_MAX } from "../base/live-probe.ts";
import type { CompleteManifest } from "./input.ts";
import { faultsOf, probeSettings } from "./live.ts";
import { larger, syntheticManifest } from "./testing.ts";

test("the probe runs the manifest's values, not the plan's", () => {
  const m = syntheticManifest((raw) => {
    larger(raw);
    raw.assets.TSLA.volBps = 412;
    raw.fees.launchPeriod.baseFeeBps = 31;
    delete raw.assets.PLTR;
  }) as CompleteManifest;
  const s = probeSettings(m);
  expect(s.stocks.map(({ ticker }) => ticker)).toEqual(["NVDA", "TSLA"]);
  expect(s.stocks[1]).toMatchObject({
    ...{ token: m.assets.TSLA?.token as string, clFeed: m.assets.TSLA?.clFeed as string },
    ...{ tickPrice8: 50_000_000, tieBandBps: 50, volBps: 412, budget: 140_000_000n },
  });
  expect(s).toMatchObject({
    ...{ strikeBps: [-150, 150], edgeBps: [-150, 150], baseFeeBps: 31, rampMaxBps: 250 },
    ...{ closeBounty: 2_000_000n, limits: [500, 5_000, 25], launchDelay: 3_600n },
  });
});

test("a step that fails or needs too much gas is a fault, and so is no answer at all", () => {
  const outcome = (what: string, gas = 1n, fault: string | null = null) =>
    ({ step: { what }, ok: fault === null, gas, fault }) as never;
  expect(faultsOf([outcome("good"), outcome("just fits", 16_777_216n)])).toEqual([]);
  expect(
    faultsOf([outcome("large", 16_777_217n), outcome("bad", 0n, "reverts 0x0cde7668")]),
  ).toEqual(["large: it needs 16777217 gas", "bad: reverts 0x0cde7668"]);
  expect(faultsOf([])).toEqual(["the node gave no answer"]);
});

test("the made-up day is short when the quietest feed would be too old at the end of a usual one", () => {
  const now = BigInt(Date.UTC(2026, 11, 24, 20, 39) / 1_000);
  const hours = (n: number) => BigInt(n * 3_600);
  const length = (age: bigint) => {
    const { openTs, closeTs, dayId } = madeUpDay(now, now - age);
    // It can still be listed, and it lies within one day.
    expect(openTs - now).toBeGreaterThan(3_600n);
    expect(Number((closeTs - 1n) / 86_400n)).toBe(dayId);
    return closeTs - openTs;
  };
  expect(length(0n)).toBe(23_400n);
  expect(length(hours(15))).toBe(12_600n);
});

test("a market ends by the price of its listing, and is void when the feed's newest round is too old at the bell", () => {
  expect([-150, 0, 150].map((strike) => expectedEnd(strike, 50))).toEqual(["YES", "tie", "NO"]);
  expect(expectedEnd(0, 50, STALE_MAX)).toBe("tie");
  // The contract takes no price from it, whatever the strike is.
  for (const strike of [-150, 0, 150])
    expect(expectedEnd(strike, 50, STALE_MAX + 1n)).toBe("stale");
});
