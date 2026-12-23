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

describe.skipIf(noPg())("indexer --check", () => {
  let t: Awaited<ReturnType<typeof ownedDatabase>>;
  let a: FakeRpc;
  let b: FakeRpc;
  const env = (over: Record<string, string> = {}) => ({
    DATABASE_URL: t.urlAs("closari_indexer"),
    RPC_URL: a.url,
    RPC_URL_SECONDARY: b.url,
    FACTORY_ADDRESS: contractAt(0xf0),
    START_BLOCK: "900",
    RPC_ARCHIVE: "true",
    LAUNCH_DATE: "2026-12-23",
    TIMELOCK_FINAL_DELAY_BY: "2026-12-30",
    ALERT_WEBHOOK_URL: HOOK,
    ...over,
  });
  beforeAll(async () => {
    a = fakeRpc({ path: "/v2/Pr0viderKey1" });
    b = fakeRpc({ path: "/v2/Pr0viderKey2", hostname: "localhost" });
    t = await ownedDatabase();
    const h = openDb(t.urlAs("closari_indexer"), { max: 1 });
    await migrate(h.sql);
    await h.close();
  });
  beforeEach(() => {
    for (const r of [a, b]) Object.assign(r, { archive: true, age: 1 });
  });
  afterAll(async () => {
    for (const r of [a, b]) r?.stop();
    await t?.drop();
  });

  test("passes, writes nothing, and shows no setting", async () => {
    const r = await check(env(), "4663");
    expect([r.missing, r.err, r.code]).toEqual([[], "", 0]);
    expect(r.out).toContain("indexer check passed");
    expect(r.out).toContain("level 3) (served)");
    expect(r.out).not.toMatch(/Pr0vider|T0k3n|check\.invalid/);
    const [n] = await t.sql`select (select count(*) from indexer_meta)::int as meta,
      (select count(*) from service_state)::int as state, (select count(*) from alerts)::int as alerts`;
    expect(n).toMatchObject({ meta: 0, state: 0, alerts: 0 });
  }, 60_000);

  test("no heartbeat is a notice and no fault; one that is set is never shown", async () => {
    const none = await check(env(), "4663");
    expect(none.out).toContain("  notice   no heartbeat: without HEARTBEAT_URL nobody outside");
    expect([none.missing, none.code]).toEqual([[], 0]);
    const set = await check(env({ HEARTBEAT_URL: "https://beat.check.invalid/T0k3n" }), "4663");
    expect(set.out).toContain("  notice   HEARTBEAT_URL is set (nothing was sent)");
    expect([set.missing, set.code]).toEqual([[], 0]);
    const bad = await check(env({ HEARTBEAT_URL: "http://beat.check.invalid/T0k3n" }), "4663");
    expect(bad.missing[0]).toEndWith("HEARTBEAT_URL must be an https URL without a user");
    expect(set.out + bad.out + set.err + bad.err).not.toMatch(/T0k3n|check\.invalid/);
  }, 60_000);

  test("RPC_ARCHIVE=true is not believed; the launch's days are needed on the live chain", async () => {
    a.archive = false;
    const r = await check(env(), "4663");
    expect(r.missing).toEqual([
      expect.stringContaining("RPC_ARCHIVE is true, but the node does not serve old state"),
    ]);
    const { RPC_ARCHIVE: _, ...unset } = env();
    expect((await check(unset, "4663")).missing[0]).toContain("does not serve historical state");
    expect((await check(env({ RPC_ARCHIVE: "false" }), "4663")).code).toBe(0);
    const { LAUNCH_DATE: _l, TIMELOCK_FINAL_DELAY_BY: _t, ...rest } = env();
    expect((await check(rest, "4663")).missing[0]).toContain(
      "LAUNCH_DATE is not set; TIMELOCK_FINAL_DELAY_BY is not set",
    );
  }, 60_000);
});
