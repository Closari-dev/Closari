// The two changes that follow from the launch day: when they can be made, when they are named, and what is right on the chain.
import { expect, test } from "bun:test";
import { asOfNow, dueSoon, fullFeeProblem, withFullFee } from "./due.ts";
import type { CompleteManifest } from "./input.ts";
import { movedTo, syntheticManifest } from "./testing.ts";

const m = syntheticManifest((raw) => movedTo(raw, "2026-12-30")) as CompleteManifest;
const HOUR = 3_600n;
const at = (iso: string) => BigInt(Date.parse(iso) / 1_000);
/** Midnight in New York on the day of the full fee. */
const DAY = at("2027-01-13T05:00:00Z");

test("the full fee is signed two days ahead with the final delay, one hour ahead with the first one, and never earlier", () => {
  const early = fullFeeProblem(m, 48n * HOUR, DAY - 48n * HOUR - 1n);
  expect(early).toContain("announced for 2027-01-13");
  expect(early).toEndWith("make it from 2027-01-11T05:00 UTC on");
  expect(fullFeeProblem(m, 48n * HOUR, DAY - 48n * HOUR)).toBeNull();
  expect(fullFeeProblem(m, HOUR, DAY - 2n * HOUR)).toContain(
    "make it from 2027-01-13T04:00 UTC on",
  );
  expect(fullFeeProblem(m, HOUR, DAY - HOUR)).toBeNull();
});

test("the full fee on the chain is right from its day on, and a fault before it", () => {
  const { launchPeriod, baseFeeBps } = m.fees;
  expect([launchPeriod.baseFeeBps, baseFeeBps]).toEqual([25, 50]);
  const expected = (base: number, now: bigint) =>
    asOfNow(m, base, now).fees.launchPeriod.baseFeeBps;
  expect(expected(50, DAY - 1n)).toBe(25);
  expect(expected(50, DAY)).toBe(50);
  // The first one is no fault afterwards, and it is named as overdue.
  expect(expected(25, DAY + 30n * 86_400n)).toBe(25);
  expect(expected(40, DAY)).toBe(25);
  expect(withFullFee(m).fees.launchPeriod.endDate).toBe("2027-01-13");
});

test("both are named from a week before, and called overdue once the day is there", () => {
  const says = (base: number, delay: bigint, now: bigint) =>
    dueSoon(asOfNow(m, base, now), base, delay, now).map(({ item, text }) => [item, text] as const);
  expect(says(25, HOUR, DAY - 7n * 86_400n - 1n)).toEqual([]);
  const week = says(25, HOUR, DAY - 7n * 86_400n);
  expect(week.map(([item]) => item)).toEqual(["full fee", "final delay"]);
  expect(week[0]?.[1]).toBe(
    "the base fee of 0.5% was announced for 2027-01-13. The owner signs it from 2027-01-13T04:00 UTC on, and anybody executes it 1 h later: bun run launch:batch --full-fee",
  );
  expect(week[1]?.[1]).toContain("48 h is due by 2027-01-13");
  expect(week[1]?.[1]).toEndWith("bun run launch:batch --final-delay");
  // With the final delay in force only the fee is left, and it has to be signed two days ahead.
  const [fee, ...more] = says(25, 48n * HOUR, DAY - 3n * 86_400n);
  expect(more).toEqual([]);
  expect(fee?.[1]).toContain(
    "signs it from 2027-01-11T05:00 UTC on, and anybody executes it 48 h later",
  );
  // The delay may come on its last day; the fee has begun by then.
  const late = says(25, HOUR, DAY).map(([item, text]) => [item, text.startsWith("OVERDUE")]);
  expect(late).toEqual([
    ["full fee", true],
    ["final delay", false],
  ]);
  expect(says(25, HOUR, DAY + 86_400n)[1]?.[1]).toStartWith("OVERDUE");
  expect(says(50, 48n * HOUR, DAY + 86_400n)).toEqual([]);
  // A manifest with one fee has nothing to raise.
  const flat = withFullFee(m);
  expect(dueSoon(flat, 50, 48n * HOUR, DAY)).toEqual([]);
});
