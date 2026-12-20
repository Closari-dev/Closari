import { describe, expect, test } from "bun:test";
import type { Geo } from "../../src/live/api/types.ts";
import { flowErrorText } from "../../src/live/desk.ts";
import {
  type Action,
  allows,
  GeoRefused,
  geoBlockedText,
  geoState,
  REGION_UNKNOWN,
  requireAllowed,
} from "../../src/live/geo.ts";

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
    const blocked: Geo = {
      country: "FR",
      region: null,
      blocked: true,
      reason: "country",
      mode: "header",
      scope: [],
      open: "",
      note: "",
    };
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

describe("geoBlockedText", () => {
  const open = { kind: "open" } as const;
  const blocked = { kind: "blocked", country: "FR" } as const;
  const unknown = { kind: "unknown" } as const;
  test("null whenever allows() lets the action through", () => {
    for (const a of all) expect(geoBlockedText(open, a)).toBeNull();
    for (const a of all.filter((x) => !gated.includes(x))) {
      expect(geoBlockedText(blocked, a)).toBeNull();
      expect(geoBlockedText(unknown, a)).toBeNull();
    }
  });
  test("a sentence per refused action", () => {
    expect(geoBlockedText(blocked, "deposit")).toBe(
      "New positions are not available from your region.",
    );
    expect(geoBlockedText(blocked, "buy")).toBe(
      "New positions are not available from your region.",
    );
    expect(geoBlockedText(blocked, "stake")).toBe("New stakes are not available from your region.");
    expect(geoBlockedText(unknown, "deposit")).toBe(REGION_UNKNOWN);
  });
});

describe("requireAllowed (re-checked at the action)", () => {
  test("throws GeoRefused with the region sentence for a gated action, passes otherwise", () => {
    const blocked = { kind: "blocked", country: "FR" } as const;
    expect(() => requireAllowed(blocked, "buy")).toThrow(GeoRefused);
    expect(() => requireAllowed(blocked, "deposit")).toThrow(
      "New positions are not available from your region.",
    );
    expect(() => requireAllowed({ kind: "unknown" }, "stake")).toThrow(REGION_UNKNOWN);
    expect(() => requireAllowed(blocked, "sell")).not.toThrow();
    expect(() => requireAllowed({ kind: "open" }, "buy")).not.toThrow();
  });
  test("the flows' error text shows the region sentence", () => {
    expect(flowErrorText(new GeoRefused("New stakes are not available from your region."))).toBe(
      "New stakes are not available from your region.",
    );
  });
});
