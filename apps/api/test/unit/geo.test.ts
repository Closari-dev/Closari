import { describe, expect, test } from "bun:test";
import type { ClientInfo } from "../../src/client.ts";
import { loadApiConfig } from "../../src/config.ts";
import { geoDecision, geoOf } from "../../src/geo.ts";

const base = {
  DATABASE_URL: "postgres://unused@127.0.0.1:1/unused",
  RPC_URL: "x",
  FACTORY_ADDRESS: "0x9A9f2CCfdE556A7E9Ff0848998Aa4a0CFD8863AE",
};
const cfg = (env: Record<string, string> = {}) => loadApiConfig({ ...base, ...env });
const who = (o: Partial<ClientInfo> = {}): ClientInfo => ({
  ip: "203.0.113.9",
  country: null,
  region: null,
  asn: null,
  trusted: true,
  apiKey: null,
  ...o,
});

describe("geofence modes (spec §8.8)", () => {
  test("off: nothing is blocked", () => {
    expect(geoDecision(cfg({ GEOFENCE_MODE: "off" }), who({ country: "US" })).blocked).toBe(false);
  });
  test("header: a listed country or region is blocked; a missing header passes", () => {
    expect(geoDecision(cfg(), who({ country: "US" }))).toEqual({
      blocked: true,
      reason: "country",
    });
    expect(geoDecision(cfg(), who({ country: "JP" })).blocked).toBe(false);
    expect(geoDecision(cfg(), who({ country: "JP", region: "UA-43" }))).toEqual({
      blocked: true,
      reason: "region",
    });
    expect(geoDecision(cfg(), who()).blocked).toBe(false);
  });
  test("strict: a missing or empty country is blocked too", () => {
    expect(geoDecision(cfg({ GEOFENCE_MODE: "strict" }), who())).toEqual({
      blocked: true,
      reason: "noCountry",
    });
    expect(geoDecision(cfg({ GEOFENCE_MODE: "strict" }), who({ country: "JP" })).blocked).toBe(
      false,
    );
  });
  test("ASN block list, only when the ASN header is configured", () => {
    const c = cfg({
      GEOFENCE_ASN_HEADER: "X-Closari-ASN",
      GEOFENCE_ASN_BLOCKLIST: "AS64500, 64501",
    });
    expect(geoDecision(c, who({ country: "JP", asn: "64500" }))).toEqual({
      blocked: true,
      reason: "asn",
    });
    expect(
      geoDecision(cfg({ GEOFENCE_ASN_BLOCKLIST: "64500" }), who({ country: "JP", asn: "64500" }))
        .blocked,
    ).toBe(false);
  });
});

describe("geofence header hygiene (review M3, M4)", () => {
  test("strict: a malformed or placeholder country counts as missing", () => {
    const strict = cfg({ GEOFENCE_MODE: "strict" });
    for (const country of ["XX", "T1", "USA", "1A", "u"])
      expect(geoDecision(strict, who({ country }))).toEqual({ blocked: true, reason: "noCountry" });
    expect(geoDecision(cfg(), who({ country: "XX" })).blocked).toBe(false);
  });
  test("a region without a hyphen is prefixed with the country", () => {
    expect(geoOf(who({ country: "US", region: "NY" }))).toEqual({ country: "US", region: "US-NY" });
    expect(geoOf(who({ country: "JP", region: "JP-13" })).region).toBe("JP-13");
    expect(geoOf(who({ country: null, region: "43" })).region).toBeNull();
    expect(geoDecision(cfg(), who({ country: "XX", region: "UA-43" }))).toEqual({
      blocked: true,
      reason: "region",
    });
  });
});
