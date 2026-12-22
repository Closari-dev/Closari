import { describe, expect, test } from "bun:test";
import { poolCopy as C } from "../src/index.ts";

describe("pool copy", () => {
  test("durationText", () => {
    const seconds = [1, 60, 5_400, 3_600, 7_200, 172_800, 259_200, 2_592_000];
    expect(seconds.map(C.durationText)).toEqual([
      "1 second",
      "1 minute",
      "90 minutes",
      "1 hour",
      "2 hours",
      "48 hours",
      "3 days",
      "30 days",
    ]);
  });

  test("delayText: the delay in force, then the plan; no number when the read failed", () => {
    expect(C.delayText(3_600)).toBe(
      "A change to the contracts' settings waits at least 1 hour before it takes effect. The plan is 1 hour during the launch period and 48 hours after it.",
    );
    expect(C.delayText(0)).toStartWith("A change to the contracts' settings has no delay now.");
    for (const none of [null, undefined]) {
      expect(C.delayText(none)).toContain("could not be read");
      expect(C.delayText(none)).not.toMatch(/\d/);
    }
  });
});
