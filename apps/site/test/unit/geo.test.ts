import { describe, expect, test } from "bun:test";
import type { Geo } from "../../src/live/api/types.ts";
import { flowErrorText } from "../../src/live/desk.ts";
import {
  type Action,
  allows,
  GeoRefused,
  geoBlockedText,
  geoNotice,
  geoState,
  NO_COUNTRY_BUY,
  REGION_UNKNOWN,
  requireAllowed,
} from "../../src/live/geo.ts";

const all: Action[] = [
  "buy",
  "sell",
  "claim",
  "withdrawInstant",
  "requestWithdraw",
  "claimWithdrawal",
  "deposit",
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
    expect(geoState({ ...blocked, country: null, reason: "noCountry" }, false)).toEqual({
      kind: "noCountry",
    });
  });
  test("policy", () => {
    for (const a of all) {
      expect(allows({ kind: "open" }, a)).toBe(true);
      for (const s of [
        { kind: "unknown" },
        { kind: "noCountry" },
        { kind: "blocked", country: "FR" },
      ] as const) {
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
  test("an unknown country is told so, not that a region is blocked", () => {
    const s = { kind: "noCountry" } as const;
    expect(geoBlockedText(s, "buy")).toBe(NO_COUNTRY_BUY);
    for (const text of [geoBlockedText(s, "buy"), geoBlockedText(s, "stake"), geoNotice(s)]) {
      expect(text).toStartWith("Your country could not be determined");
      expect(text).not.toContain("region");
    }
    for (const a of all.filter((x) => !gated.includes(x))) expect(geoBlockedText(s, a)).toBeNull();
    expect(geoNotice(open)).toBeNull();
    expect(geoNotice(unknown)).toBe(REGION_UNKNOWN);
    expect(geoNotice(blocked)).toStartWith(
      "New positions and deposits are not available from your region (FR). You can still sell",
    );
  });
  test("a sentence per refused action", () => {
    expect(geoBlockedText(blocked, "buy")).toBe(
      "New positions are not available from your region.",
    );
    expect(geoBlockedText(blocked, "buy")).toBe(
      "New positions are not available from your region.",
    );
    expect(geoBlockedText(blocked, "stake")).toBe("New stakes are not available from your region.");
    expect(geoBlockedText(unknown, "stake")).toBe(REGION_UNKNOWN);
  });
});

describe("requireAllowed (re-checked at the action)", () => {
  test("throws GeoRefused with the region sentence for a gated action, passes otherwise", () => {
    const blocked = { kind: "blocked", country: "FR" } as const;
    expect(() => requireAllowed(blocked, "buy")).toThrow(GeoRefused);
    expect(() => requireAllowed(blocked, "buy")).toThrow(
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
