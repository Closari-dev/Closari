import { describe, expect, test } from "bun:test";
import { ConfigError, loadConfig } from "../../src/config.ts";

const KEY = `0x${"11".repeat(32)}`;
const FACTORY = "0x9A9f2CCfdE556A7E9Ff0848998Aa4a0CFD8863AE";
const base = {
  RPC_URL: "http://127.0.0.1:18599",
  KEEPER_PRIVATE_KEY: KEY,
  FACTORY_ADDRESS: FACTORY,
  PRICE_SOURCE: "mock",
};

describe("loadConfig", () => {
  test("defaults", () => {
    const c = loadConfig(base);
    expect(c.rpcUrl).toBe("http://127.0.0.1:18599");
    expect(c.factory).toBe(FACTORY);
    expect(c.priceSource).toBe("mock");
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
    expect(c.mockDefaultPrice8).toBe(10_000_000_000n);
    expect(c.hermesApiKeyHeader).toBe("Authorization");
    expect(c.tokens).toBeUndefined();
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
      loadConfig({ PRICE_SOURCE: "hermes", TICK_SECONDS: "zero", FACTORY_ADDRESS: "0x12" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    const m = (err as Error).message;
    for (const s of [
      "RPC_URL",
      "KEEPER_PRIVATE_KEY",
      "FACTORY_ADDRESS",
      "HERMES_URL",
      "TICK_SECONDS",
    ]) {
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
});
