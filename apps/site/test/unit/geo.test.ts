import { describe, expect, test } from "bun:test";
import type { Geo } from "../../src/live/api/types.ts";
import { type Action, allows, geoState } from "../../src/live/geo.ts";

const all: Action[] = [
  "buy",
  "sell",
  "claim",
  "deposit",
  "withdrawInstant",
  "requestWithdraw",
  "claimWithdrawal",
  "stake",
  "unstake",
];
const gated = ["buy", "deposit", "stake"];
describe("geo", () => {
  test("states", () => {
    expect(geoState(null, true)).toEqual({ kind: "unknown" });
    const blocked: Geo = { country: "FR", blocked: true, mode: "header", scope: [] };
    expect(geoState(blocked, false)).toEqual({ kind: "blocked", country: "FR" });
    expect(geoState({ ...blocked, blocked: false }, false)).toEqual({ kind: "open" });
  });
  test("policy", () => {
    for (const a of all) {
      expect(allows({ kind: "open" }, a)).toBe(true);
      for (const s of [{ kind: "unknown" }, { kind: "blocked", country: "FR" }] as const) {
        expect(allows(s, a)).toBe(!gated.includes(a));
      }
    }
  });
});
