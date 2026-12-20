import { describe, expect, test } from "bun:test";
import type { ClientInfo } from "../../src/client.ts";
import { loadApiConfig } from "../../src/config.ts";
import { geoDecision } from "../../src/geo.ts";

const base = {
  DATABASE_URL: "x",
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
