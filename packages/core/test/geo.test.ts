import { describe, expect, test } from "bun:test";
import { geo } from "../src/index.ts";

describe("geofence list (Overview §10)", () => {
  test("79 countries, unique ISO alpha-2 codes, each with a reason", () => {
    const codes = geo.BLOCKED_COUNTRIES.map((c) => c.code);
    expect(codes.length).toBe(79);
    expect(new Set(codes).size).toBe(79);
    for (const c of geo.BLOCKED_COUNTRIES) {
      expect(c.code).toMatch(/^[A-Z]{2}$/);
      expect(c.reason.length).toBeGreaterThan(3);
    }
  });
  test("covers the named groups, (U) entries included", () => {
    for (const c of [
      "US",
      "PR",
      "UM",
      "CA",
      "GB",
      "JE",
      "GI",
      "DE",
      "FR",
      "IS",
      "NO",
      "GF",
      "AX",
      "CH",
      "AE",
      "AU",
      "SG",
      "TH",
      "TW",
      "BR",
      "AR",
      "KR",
      "UA",
      "CU",
      "IR",
      "KP",
      "SY",
      "RU",
      "BY",
      "ML",
    ])
      expect(geo.isBlockedCountry(c)).toBe(true);
    expect(geo.isBlockedCountry("jp")).toBe(false);
    expect(geo.isBlockedCountry("de")).toBe(true);
    expect(geo.isBlockedCountry("")).toBe(false);
    expect(geo.isBlockedCountry(null)).toBe(false);
  });
  test("regions are listed even though their country is", () => {
    expect(geo.BLOCKED_REGIONS.map((r) => r.code)).toEqual(["UA-43", "UA-40", "UA-14", "UA-09"]);
    expect(geo.isBlockedRegion("ua-43")).toBe(true);
    expect(geo.isBlockedRegion("UA-30")).toBe(false);
  });
});
