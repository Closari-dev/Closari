import { describe, expect, test } from "bun:test";
import { assertChain, ConfigError, loadConfig, MOCK_CHAIN_ID } from "../../src/config.ts";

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
    expect(c.maxQueueItems).toBe(150);
    expect(c.claimTraders).toBe(true);
    expect(c.claimChunk).toBe(100);
    expect(c.claimMaxAgeDays).toBe(90);
    expect(c.bountyClaimMin).toBe(5_000_000n);
    expect(c.actionDelaySeconds).toBe(0);
    expect(c.logChunkBlocks).toBe(10_000n);
    expect(c.rpcBatchSize).toBe(100);
    expect(c.txTimeoutSeconds).toBe(120);
    expect(c.reservedAlertBps).toBeUndefined();
    expect(c.startBlock).toBeUndefined();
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

  test("RPC_URL_SECONDARY is the second RPC; RPC_URL_2 still works, with a line that names no value", () => {
    const lines: string[] = [];
    const load = (env: Record<string, string>) =>
      loadConfig({ ...base, ...env }, (m) => lines.push(m));
    expect(load({ RPC_URL_SECONDARY: "http://b.invalid" }).rpcUrl2).toBe("http://b.invalid");
    expect(lines).toEqual([]);
    expect(load({ RPC_URL_2: "http://old.invalid/k3y" }).rpcUrl2).toBe("http://old.invalid/k3y");
    expect(lines).toEqual([
      "keeper configuration: RPC_URL_2 is deprecated: rename it to RPC_URL_SECONDARY",
    ]);
    expect(
      load({ RPC_URL_2: "http://old.invalid", RPC_URL_SECONDARY: "http://b.invalid" }).rpcUrl2,
    ).toBe("http://b.invalid");
  });

  test("MOCK_ROUNDS is refused on any chain but local anvil", () => {
    const mock = {
      mockRounds: true,
      rpcUrl: "http://a.invalid",
      rpcUrl2: "http://b.invalid",
      startBlock: 1n,
      maxFeeGwei: 1n,
    };
    expect(() => assertChain(mock, MOCK_CHAIN_ID)).not.toThrow();
    for (const id of [1, 8453]) expect(() => assertChain(mock, id)).toThrow(ConfigError);
    expect(() => assertChain({ ...mock, mockRounds: false }, 8453)).not.toThrow();
  });

  test("chain 8453 needs a second RPC, START_BLOCK and MAX_FEE_GWEI: one refusal names what is missing, and no value", () => {
    const problems = (env: Record<string, string>, id = 8453) => {
      try {
        assertChain(
          loadConfig({ ...base, MOCK_ROUNDS: "false", ...env }, () => {}),
          id,
        );
        return "";
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        return (e as Error).message;
      }
    };
    const none = problems({ RPC_URL: "https://rpc.example/v2/k3y" });
    expect(none).toBe(
      "keeper configuration: RPC_URL_SECONDARY is required on chain 8453; START_BLOCK is required on chain 8453; MAX_FEE_GWEI is required on chain 8453",
    );
    expect(problems({ RPC_URL_SECONDARY: "http://b.invalid" })).not.toContain("RPC_URL_SECONDARY");
    expect(problems({ START_BLOCK: "5" })).not.toContain("START_BLOCK");
    expect(problems({ MAX_FEE_GWEI: "1" })).not.toContain("MAX_FEE_GWEI");
    const rest = { START_BLOCK: "5", MAX_FEE_GWEI: "1" };
    expect(problems({ RPC_URL_SECONDARY: base.RPC_URL, ...rest })).toBe(
      "keeper configuration: RPC_URL_SECONDARY must be another RPC than RPC_URL",
    );
    expect(problems({ RPC_URL_2: "http://b.invalid", ...rest })).toBe("");
    // Any other chain starts without them.
    expect(problems({}, MOCK_CHAIN_ID)).toBe("");
  });
});
