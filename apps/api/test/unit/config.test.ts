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
    expect(c.relayPublicTestAccounts).toBe(false);
  });
  test("ALERT_WEBHOOK_URL_CRITICAL and _WARN, each falling back to ALERT_WEBHOOK_URL", () => {
    const ALERT_WEBHOOK_URL = "https://hook.example/both";
    const ALERT_WEBHOOK_URL_WARN = "https://hook.example/warn";
    expect(loadApiConfig(base).alertWebhooks).toEqual({});
    expect(
      loadApiConfig({ ...base, ALERT_WEBHOOK_URL, ALERT_WEBHOOK_URL_WARN }).alertWebhooks,
    ).toEqual({ critical: ALERT_WEBHOOK_URL, warn: ALERT_WEBHOOK_URL_WARN });
  });
  test("relay gas: a 600,000 ceiling and a daily gas cap on by default (RELAY_DAILY_MAX × RELAY_MAX_GAS × 1 gwei)", () => {
    const c = loadApiConfig(base);
    expect([c.relayMaxGas, c.relayDailyGasWei]).toEqual([600_000n, 500n * 600_000n * 10n ** 9n]);
    const d = loadApiConfig({ ...base, RELAY_DAILY_MAX: "10", RELAY_MAX_GAS: "400000" });
    expect(d.relayDailyGasWei).toBe(10n * 400_000n * 10n ** 9n);
    expect(loadApiConfig({ ...base, RELAY_DAILY_GAS_WEI: "7" }).relayDailyGasWei).toBe(7n);
    expect(() => loadApiConfig({ ...base, RELAY_MAX_GAS: "20000" })).toThrow(/RELAY_MAX_GAS/);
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
  test("the pool's opening amount is optional and in base units: a whole number of USDG is refused", () => {
    expect(loadApiConfig(base).poolOpeningUsdg).toBeUndefined();
    expect(loadApiConfig({ ...base, POOL_OPENING_USDG: "7150000000" }).poolOpeningUsdg).toBe(
      7_150_000_000n,
    );
    for (const bad of ["7150", "7150.5", "0"])
      expect(() => loadApiConfig({ ...base, POOL_OPENING_USDG: bad })).toThrow(/POOL_OPENING_USDG/);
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
  test("a malformed DATABASE_URL is refused with the other problems, and nothing of it is shown", () => {
    let msg = "";
    try {
      loadApiConfig({
        ...base,
        DATABASE_URL: "postgres://closari:s3cret/b@127.0.0.1:18632/closari",
        RPC_BATCH_SIZE: "0",
      });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("DATABASE_URL must be a postgres://");
    expect(msg).toContain("RPC_BATCH_SIZE");
    expect(msg).not.toContain("s3cret");
  });
});
