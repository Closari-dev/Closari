import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { chain } from "@closari/core";
import { contractAt, fakeRpc, liveView } from "@closari/service/testing";

const HOOK = "https://hooks.check.invalid/services/T0k3nT0k3n";
const KEY = `0x${"5e".repeat(32)}`;
const a = fakeRpc({ path: "/v2/Pr0viderKey1" });
const b = fakeRpc({ path: "/v2/Pr0viderKey2", hostname: "localhost" });
afterAll(() => {
  for (const r of [a, b]) r.stop();
});
beforeEach(() => {
  for (const r of [a, b]) {
    Object.assign(r, {
      chainId: 8453,
      age: 1,
      balance: 10n ** 18n,
      deployed: true,
      broken: false,
      receipts: true,
    });
    r.asked.clear();
  }
});
const env = (over: Record<string, string> = {}) => ({
  RPC_URL: a.url,
  RPC_URL_SECONDARY: b.url,
  KEEPER_PRIVATE_KEY: KEY,
  FACTORY_ADDRESS: contractAt(0xf0),
  START_BLOCK: "900",
  MAX_FEE_GWEI: "1",
  ALERT_WEBHOOK_URL: HOOK,
  ...over,
});
async function check(env: Record<string, string>, ...args: string[]) {
  const p = Bun.spawn(
    [process.execPath, join(import.meta.dir, "../../src/main.ts"), "--check", ...args],
    {
      env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", ...env },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { out, err, code, missing: out.split(/\r?\n/).filter((l) => l.startsWith("  MISSING")) };
}

describe("keeper --check", () => {
  test("passes, ends, sends nothing, and shows no setting", async () => {
    const r = await check(env(), "8453");
    expect([r.missing, r.err, r.code]).toEqual([[], "", 0]);
    expect(r.out).toContain("keeper check passed");
    a.balance = 6n * 10n ** 16n;
    expect((await check(env(), "8453")).out).toContain("(0.0600 ETH, better 0.1000 ETH)");
    expect(r.out).toMatch(/gas money of 0x[0-9a-fA-F]{40} \(1\.0000 ETH\)/);
    expect(r.out).not.toMatch(/Pr0vider|T0k3n|5e5e5e|check\.invalid/);
    for (const x of [a, b]) expect([...x.asked].filter((m) => /send/.test(m))).toEqual([]);
    // Event logs are read from the primary only.
    expect([a, b].map((x) => x.asked.has("eth_getLogs"))).toEqual([true, false]);
  }, 30_000);

  test("the node for transactions must know what it does not know; the other one need not", async () => {
    a.receipts = false;
    const r = await check(env(), "8453");
    expect(r.code).toBe(1);
    expect(r.missing).toHaveLength(1);
    expect(r.missing[0]).toContain("receipts from RPC_URL: no receipts");
    expect(r.missing[0]).toContain("Set TX_RPC=secondary");
    expect((await check(env({ TX_RPC: "secondary" }), "8453")).missing).toEqual([]);
    Object.assign(a, { receipts: true });
    Object.assign(b, { receipts: false });
    const other = await check(env({ TX_RPC: "secondary" }), "8453");
    expect(other.missing[0]).toContain("receipts from RPC_URL_SECONDARY: no receipts");
  }, 60_000);

  test("a stock without a date in the list of ex-days is a fault on the live chain", async () => {
    const nvda = liveView(0, `0x${"1f".repeat(20)}`).toLowerCase();
    const other = `0x${"12".repeat(20)}`;
    for (const r of [a, b])
      r.stocks = {
        [nvda]: chain.LAUNCH_STOCKS[0]?.token as string,
        [other]: `0x${"13".repeat(20)}`,
      };
    const known = await check(env({ TOKENS: nvda }), "8453");
    expect([known.missing, known.code]).toEqual([[], 0]);
    expect(known.out).toMatch(/the known ex-days of TOKENS \(NVDA until \d{4}-\d\d-\d\d\)/);
    // The line names both addresses: the one in the settings and the stock token behind it.
    expect(known.out).toContain(`the stocks behind TOKENS (`);
    expect(known.out).toContain(` is ${chain.LAUNCH_STOCKS[0]?.token}`);
    const r = await check(env({ TOKENS: `${nvda},${other}` }), "8453");
    expect([r.missing.length, r.code]).toEqual([1, 1]);
    expect(r.missing[0]?.toLowerCase()).toContain(`${other} stands for 0x13`);
    expect(r.missing[0]).toContain("not in LAUNCH_STOCKS");
    // The test network has tokens of its own.
    a.chainId = b.chainId = 31337;
    expect((await check(env({ TOKENS: other }), "31337")).missing).toEqual([]);
  }, 30_000);

  test("no heartbeat is a notice and no fault; one that is set is never shown", async () => {
    const none = await check(env(), "8453");
    expect(none.out).toContain("  notice   no heartbeat: without HEARTBEAT_URL nobody outside");
    expect([none.missing, none.code]).toEqual([[], 0]);
    const set = await check(env({ HEARTBEAT_URL: "https://beat.check.invalid/T0k3n" }), "8453");
    expect(set.out).toContain("  notice   HEARTBEAT_URL is set (nothing was sent)");
    expect([set.missing, set.code]).toEqual([[], 0]);
    const bad = await check(env({ HEARTBEAT_URL: "http://beat.check.invalid/T0k3n" }), "8453");
    expect(bad.missing[0]).toEndWith("HEARTBEAT_URL must be an https URL without a user");
    expect(set.out + bad.out + set.err + bad.err).not.toMatch(/T0k3n|check\.invalid/);
  }, 60_000);

  test("names everything that does not hold in one run", async () => {
    b.age = 600;
    a.balance = 49n * 10n ** 15n;
    const r = await check(env({ ALERT_WEBHOOK_URL: "" }), "8453");
    expect(r.code).toBe(1);
    expect(r.missing).toHaveLength(3);
    expect(r.missing[0]).toMatch(/RPC_URL_SECONDARY: its newest block is 60\d s old/);
    expect(r.missing[1]).toContain("ALERT_WEBHOOK_URL_CRITICAL is not set");
    expect(r.missing[2]).toContain("it holds 0.0490 ETH and needs 0.0500 ETH");
  }, 30_000);

  test("the wanted chain decides which settings are needed, whatever the RPC serves", async () => {
    a.chainId = b.chainId = 31337;
    const { MAX_FEE_GWEI: _, ...rest } = env();
    const r = await check(rest, "8453");
    expect(r.missing[0]).toContain("MAX_FEE_GWEI is required on chain 8453");
    const wrong = await check(env(), "8453");
    expect(wrong.missing.join()).toContain("RPC_URL: it serves chain 31337, not 8453");
    expect((await check(env(), "mainnet")).missing.join()).toContain("must be a chain id");
  }, 30_000);

  test("a key that belongs to another service", async () => {
    const r = await check(env({ DATABASE_URL: "postgres://closari_api:x1x2x3@h/closari" }), "8453");
    expect(r.missing[0]).toContain("DATABASE_URL is not the keeper's");
    expect(r.out).not.toContain("x1x2x3");
  }, 30_000);

  test("the devnet without a chain id", async () => {
    // Its clock is not the wall's, it has one RPC, and nobody is paged.
    Object.assign(a, { chainId: 31337, age: 90_000 });
    const r = await check({
      RPC_URL: a.url,
      KEEPER_PRIVATE_KEY: KEY,
      FACTORY_ADDRESS: contractAt(0xf0),
    });
    expect([r.missing, r.code]).toEqual([[], 0]);
  }, 30_000);
});
