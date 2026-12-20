import { describe, expect, test } from "bun:test";
import { loadApiConfig } from "../../src/config.ts";

const base = {
  DATABASE_URL: "postgres://closari_api:pw@127.0.0.1:18632/closari",
  RPC_URL: "http://127.0.0.1:18545",
  FACTORY_ADDRESS: "0x9A9f2CCfdE556A7E9Ff0848998Aa4a0CFD8863AE",
};

describe("loadApiConfig", () => {
  test("defaults (spec §10.2)", () => {
    const c = loadApiConfig(base);
    expect([c.host, c.port]).toEqual(["127.0.0.1", 18_620]);
    expect(c.trustedProxyCidrs).toEqual(["127.0.0.1/32", "::1/128"]);
    expect([c.geofenceMode, c.countryHeader, c.gasMarginBps]).toEqual([
      "header",
      "x-closari-country",
      2_500,
    ]);
    expect([c.relayEnabled, c.relayPerAccountDay, c.relayDailyMax]).toEqual([true, 20, 500]);
    expect(c.relayerPrivateKey).toBeUndefined();
  });
  test("a margin below 2,000 bps is refused; the relayer key never appears in errors", () => {
    expect(() => loadApiConfig({ ...base, GAS_MARGIN_BPS: "1999" })).toThrow(/GAS_MARGIN_BPS/);
    let msg = "";
    try {
      loadApiConfig({ ...base, RELAYER_PRIVATE_KEY: "0xdeadbeef", GEOFENCE_MODE: "loose" });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("RELAYER_PRIVATE_KEY");
    expect(msg).toContain("GEOFENCE_MODE");
    expect(msg).not.toContain("deadbeef");
  });
  test("a malformed TRUSTED_PROXY_CIDRS entry is refused (fail closed)", () => {
    for (const bad of ["10.0.0.1/", "10.0.0.1/33", "nope", "10.0.0.0/8,::1/129", "10.0.0.1/x"])
      expect(() => loadApiConfig({ ...base, TRUSTED_PROXY_CIDRS: bad })).toThrow(
        /TRUSTED_PROXY_CIDRS/,
      );
    expect(
      loadApiConfig({ ...base, TRUSTED_PROXY_CIDRS: "10.0.0.0/8, 2001:db8::/32" })
        .trustedProxyCidrs,
    ).toEqual(["10.0.0.0/8", "2001:db8::/32"]);
  });
});
