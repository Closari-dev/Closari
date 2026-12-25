// What the probe of the real chain gets from a manifest, and what it calls a fault. The probe itself needs a build and Base.
import { expect, test } from "bun:test";
import { faultsOf } from "../base/live-probe.ts";
import type { CompleteManifest } from "./input.ts";
import { probeValues } from "./live.ts";
import { larger, syntheticManifest } from "./testing.ts";

test("the probe runs the manifest's values, not the plan's", () => {
  const m = syntheticManifest((raw) => {
    larger(raw);
    raw.assets.TSLA.volBps = 412;
    raw.fees.launchPeriod.baseFeeBps = 31;
  }) as CompleteManifest;
  const v = probeValues(m);
  expect(Object.keys(v.stocks)).toEqual(Object.keys(m.assets));
  expect(v.stocks.TSLA).toEqual({
    ...{ token: m.assets.TSLA?.token as string, clFeed: m.assets.TSLA?.clFeed as string },
    ...{ tickPrice8: 50_000_000, tieBandBps: 50, volBps: 412, budget: 140_000_000n },
  });
  expect(v.strikeBps).toEqual([-150, 150]);
  expect(v.fees).toEqual([31, 250]);
  expect(v.bounties).toEqual([2_000_000n, 1_000_000n, 1_000_000n]);
  expect(v.limits).toEqual([500, 5_000, 25]);
  expect([v.delay, v.opening]).toEqual([3_600n, 5_000_000_000n]);
});

test("a step that fails, is never reached, answers wrongly or needs too much gas is a fault", () => {
  const step = (what: string, more: object = {}) => ({ what, to: "0x", data: "0x", ...more });
  const steps = [
    step("good"),
    step("wrong", { check: () => "token: 0x66" }),
    step("large", { isTx: true }),
    step("bad"),
    step("later"),
  ] as never;
  const ok = { ok: true, gasUsed: 1n, ret: "0x" };
  const results = [ok, ok, { ...ok, gasUsed: 16_777_216n }, { ...ok, ok: false, ret: "0xab" }];
  expect(faultsOf({ steps, results: results as never })).toEqual([
    "wrong: token: 0x66",
    "large: 16798216 gas",
    "bad: it fails with 0xab",
    "later: not reached",
  ]);
});
