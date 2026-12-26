import { describe, expect, test } from "bun:test";
import { loadIndexerConfig } from "../../src/config.ts";

const base = {
  DATABASE_URL: "postgres://closari_indexer:s3cret@127.0.0.1:18632/closari",
  RPC_URL: "http://127.0.0.1:18545",
  FACTORY_ADDRESS: "0x9A9f2CCfdE556A7E9Ff0848998Aa4a0CFD8863AE",
  START_BLOCK: "1",
};

describe("loadIndexerConfig", () => {
  test("defaults (spec §10.1)", () => {
    const c = loadIndexerConfig(base);
    expect(c.startBlock).toBe(1n);
    expect([c.confirmations, c.reorgWindow, c.pollMs]).toEqual([0, 64, 1_000]);
    expect([c.logSpanInitial, c.logSpanMax]).toEqual([2_000n, 50_000n]);
    expect([c.rpcBatchSize, c.rpcConcurrency, c.lagAlertBlocks, c.reservedAlertBps]).toEqual([
      100,
      8,
      300,
      undefined,
    ]);
    expect(c.launchDate).toBeUndefined();
  });
  test("ALERT_WEBHOOK_URL_CRITICAL and _WARN, each falling back to ALERT_WEBHOOK_URL", () => {
    const ALERT_WEBHOOK_URL = "https://hook.example/both";
    const ALERT_WEBHOOK_URL_WARN = "https://hook.example/warn";
    expect(loadIndexerConfig(base).alertWebhooks).toEqual({});
    expect(
      loadIndexerConfig({ ...base, ALERT_WEBHOOK_URL, ALERT_WEBHOOK_URL_WARN }).alertWebhooks,
    ).toEqual({ critical: ALERT_WEBHOOK_URL, warn: ALERT_WEBHOOK_URL_WARN });
  });
  test("START_BLOCK is required on every chain (D8)", () => {
    const { START_BLOCK: _, ...rest } = base;
    expect(() => loadIndexerConfig(rest)).toThrow(/START_BLOCK is required/);
    expect(() => loadIndexerConfig({ ...base, START_BLOCK: "latest" })).toThrow(
      /START_BLOCK must be a whole number/,
    );
  });
  test("bad values are reported together and the database password never appears", () => {
    let msg = "";
    try {
      loadIndexerConfig({
        ...base,
        LAUNCH_DATE: "soon",
        LOG_SPAN_INITIAL: "200000",
        REORG_WINDOW: "0",
      });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("LAUNCH_DATE");
    expect(msg).toContain("LOG_SPAN_INITIAL");
    expect(msg).toContain("REORG_WINDOW");
    expect(msg).not.toContain("s3cret");
  });
  test("RPC_ARCHIVE: unset probes the RPC; true or false forces it; anything else is refused", () => {
    expect(loadIndexerConfig(base).rpcArchive).toBeUndefined();
    expect(loadIndexerConfig({ ...base, RPC_ARCHIVE: "true" }).rpcArchive).toBe(true);
    expect(loadIndexerConfig({ ...base, RPC_ARCHIVE: "false" }).rpcArchive).toBe(false);
    expect(() => loadIndexerConfig({ ...base, RPC_ARCHIVE: "yes" })).toThrow(
      /RPC_ARCHIVE must be true or false/,
    );
  });
  test("a malformed DATABASE_URL is refused with the other problems, and nothing of it is shown", () => {
    let msg = "";
    try {
      loadIndexerConfig({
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
  test("TIMELOCK_FINAL_DELAY_BY is a day that exists", () => {
    const by = (x: string) => loadIndexerConfig({ ...base, TIMELOCK_FINAL_DELAY_BY: x });
    expect(loadIndexerConfig(base).timelockFinalDelayBy).toBeUndefined();
    expect(by("2027-01-18").timelockFinalDelayBy).toBe("2027-01-18");
    for (const bad of ["soon", "2027-02-30", "18.01.2027"])
      expect(() => by(bad)).toThrow(/TIMELOCK_FINAL_DELAY_BY must be a day/);
  });
});
