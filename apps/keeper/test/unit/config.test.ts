import { describe, expect, test } from "bun:test";
import { assertMockChain, ConfigError, loadConfig, MOCK_CHAIN_ID } from "../../src/config.ts";

const KEY = `0x${"11".repeat(32)}`;
const FACTORY = "0x9A9f2CCfdE556A7E9Ff0848998Aa4a0CFD8863AE";
const base = {
  RPC_URL: "http://127.0.0.1:18599",
  KEEPER_PRIVATE_KEY: KEY,
  FACTORY_ADDRESS: FACTORY,
  MOCK_ROUNDS: "true",
};

describe("loadConfig", () => {
  test("defaults", () => {
    const c = loadConfig(base);
    expect(c.rpcUrl).toBe("http://127.0.0.1:18599");
    expect(c.factory).toBe(FACTORY);
    expect(c.tickSeconds).toBe(5);
    expect(c.listWaitSeconds).toBe(9_000);
    expect(c.listEarlyClose).toBe(false);
    expect(c.maxQueueItems).toBe(50);
    expect(c.claimTraders).toBe(true);
    expect(c.claimChunk).toBe(100);
    expect(c.claimMaxAgeDays).toBe(90);
    expect(c.bountyClaimMin).toBe(5_000_000n);
    expect(c.actionDelaySeconds).toBe(0);
    expect(c.logChunkBlocks).toBe(10_000n);
    expect(c.rpcBatchSize).toBe(100);
    expect(c.txTimeoutSeconds).toBe(120);
    expect(c.reservedAlertBps).toBe(3_500);
    expect(c.startBlock).toBe(0n);
    expect(c.mockRounds).toBe(true);
    expect(loadConfig({ ...base, MOCK_ROUNDS: undefined }).mockRounds).toBe(false);
    expect("priceSource" in c).toBe(false);
    expect(c.tokens).toBeUndefined();
  });

  test("ALERT_WEBHOOK_URL_CRITICAL and _WARN, each falling back to ALERT_WEBHOOK_URL", () => {
    const ALERT_WEBHOOK_URL = "https://hook.example/both";
    const ALERT_WEBHOOK_URL_WARN = "https://hook.example/warn";
    expect(loadConfig(base).alertWebhooks).toEqual({});
    expect(
      loadConfig({ ...base, ALERT_WEBHOOK_URL, ALERT_WEBHOOK_URL_WARN }).alertWebhooks,
    ).toEqual({ critical: ALERT_WEBHOOK_URL, warn: ALERT_WEBHOOK_URL_WARN });
  });

  test("overrides and lists", () => {
    const c = loadConfig({
      ...base,
      TOKENS: `${FACTORY.toLowerCase()}, ${FACTORY}`,
      LIST_EARLY_CLOSE: "true",
      CLAIM_TRADERS: "false",
      ACTION_DELAY_SECONDS: "20",
      BOUNTY_CLAIM_MIN: "1",
      MAX_FEE_GWEI: "3",
      START_BLOCK: "123",
    });
    expect(c.tokens).toEqual([FACTORY, FACTORY]);
    expect(c.listEarlyClose).toBe(true);
    expect(c.claimTraders).toBe(false);
    expect(c.actionDelaySeconds).toBe(20);
    expect(c.bountyClaimMin).toBe(1n);
    expect(c.maxFeeGwei).toBe(3n);
    expect(c.startBlock).toBe(123n);
  });

  test("every problem is reported at once", () => {
    let err: unknown;
    try {
      loadConfig({ TICK_SECONDS: "zero", FACTORY_ADDRESS: "0x12" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    const m = (err as Error).message;
    for (const s of ["RPC_URL", "KEEPER_PRIVATE_KEY", "FACTORY_ADDRESS", "TICK_SECONDS"]) {
      expect(m).toContain(s);
    }
  });

  test("the private key never appears in errors", () => {
    expect(() => loadConfig({ ...base, KEEPER_PRIVATE_KEY: "0xnotakey" })).toThrow(
      /KEEPER_PRIVATE_KEY/,
    );
    try {
      loadConfig({ ...base, KEEPER_PRIVATE_KEY: "0xnotakey" });
    } catch (e) {
      expect((e as Error).message).not.toContain("notakey");
    }
  });

  test("deprecated PRICE_SOURCE and HERMES_URL: one warning line each, the name only, never the value", () => {
    const warned: string[] = [];
    loadConfig(
      { ...base, PRICE_SOURCE: "hermes", HERMES_URL: "https://hermes.invalid/SECRETKEY" },
      (m) => warned.push(m),
    );
    expect(warned.length).toBe(2);
    expect(warned[0]).toContain("PRICE_SOURCE");
    expect(warned[1]).toContain("HERMES_URL");
    for (const w of warned) {
      // True on every chain: what settles, and where MOCK_ROUNDS exists. It replaces neither key on a live chain.
      expect(w).toContain("is ignored: settlement reads each asset's Chainlink proxy");
      expect(w).toContain("MOCK_ROUNDS is for a local anvil chain only");
      expect(w).not.toContain("replaces");
      expect(w).not.toContain("SECRETKEY");
      expect(w).not.toContain("hermes.invalid");
      expect(w.includes("\n")).toBe(false);
    }
    const none: string[] = [];
    loadConfig(base, (m) => none.push(m));
    expect(none).toEqual([]);
  });

  test("MOCK_ROUNDS is refused on any chain but local anvil", () => {
    expect(MOCK_CHAIN_ID).toBe(31337);
    expect(() => assertMockChain({ mockRounds: true }, 31337)).not.toThrow();
    expect(() => assertMockChain({ mockRounds: false }, 4663)).not.toThrow();
    expect(() => assertMockChain({ mockRounds: true }, 4663)).toThrow(ConfigError);
    expect(() => assertMockChain({ mockRounds: true }, 4663)).toThrow(/MOCK_ROUNDS.*4663/);
  });
});
