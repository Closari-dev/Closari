import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { migrate, openDb } from "@closari/db";
import { noPg, ownedDatabase } from "@closari/db/testing";
import { contractAt, type FakeRpc, fakeRpc } from "@closari/service/testing";

const HOOK = "https://hooks.check.invalid/services/T0k3nT0k3n";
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

describe.skipIf(noPg())("api --check", () => {
  let t: Awaited<ReturnType<typeof ownedDatabase>>;
  let a: FakeRpc;
  const env = (over: Record<string, string> = {}) => ({
    DATABASE_URL: t.urlAs("closari_api"),
    RPC_URL: a.url,
    FACTORY_ADDRESS: contractAt(0xf0),
    RELAYER_PRIVATE_KEY: `0x${"5e".repeat(32)}`,
    RELAY_MIN_BALANCE_WEI: "20000000000000000",
    MAX_FEE_GWEI: "1",
    GEOFENCE_MODE: "strict",
    ALERT_WEBHOOK_URL: HOOK,
    ...over,
  });
  beforeAll(async () => {
    a = fakeRpc({ path: "/v2/Pr0viderKey1" });
    t = await ownedDatabase();
    const h = openDb(t.urlAs("closari_indexer"), { max: 1 });
    await migrate(h.sql);
    await h.close();
  });
  beforeEach(() => {
    Object.assign(a, { balance: 10n ** 18n, receipts: true });
  });
  afterAll(async () => {
    a?.stop();
    await t?.drop();
  });

  test("passes, opens no port, writes nothing, and shows no setting", async () => {
    // The port is taken, as it is by the devnet's API when the switch to mainnet asks.
    const busy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("x") });
    const r = await check(env({ API_PORT: String(busy.port) }), "8453");
    busy.stop(true);
    expect([r.missing, r.err, r.code]).toEqual([[], "", 0]);
    expect(r.out).toContain("api check passed");
    expect(r.out).not.toMatch(/Pr0vider|T0k3n|5e5e5e|check\.invalid/);
    const [n] = await t.sql`select (select count(*) from service_state)::int as state,
      (select count(*) from alerts)::int as alerts`;
    expect(n).toMatchObject({ state: 0, alerts: 0 });
  }, 60_000);

  test("a node that does not say null for an unknown transaction is refused for a relayer, and only for one", async () => {
    a.receipts = false;
    const r = await check(env(), "8453");
    expect(r.missing).toEqual([expect.stringContaining("receipts from RPC_URL: no receipts")]);
    const { RELAYER_PRIVATE_KEY: _, ...reader } = env();
    expect((await check(reader, "8453")).missing).toEqual([]);
  }, 60_000);

  test("what must not be on the live chain, a relayer without money, one that is switched off", async () => {
    const r = await check(env({ RELAY_PUBLIC_TEST_ACCOUNTS: "true", MAX_FEE_GWEI: "" }), "8453");
    expect(r.missing[0]).toContain("RELAY_PUBLIC_TEST_ACCOUNTS must not be set on the live chain");
    for (const args of [["8453"], []])
      for (const mode of ["header", "off"]) {
        const geo = await check(env({ GEOFENCE_MODE: mode }), ...args);
        expect([geo.code, geo.missing.length]).toEqual([1, 1]);
        expect(geo.missing[0]).toContain("GEOFENCE_MODE");
      }
    expect(r.missing[0]).toContain("MAX_FEE_GWEI is not set");
    a.balance = 10n ** 16n;
    expect((await check(env(), "8453")).missing[0]).toContain("needs 0.0200 ETH");
    expect((await check(env({ RELAY_ENABLED: "false" }), "8453")).code).toBe(0);
  }, 60_000);
});
