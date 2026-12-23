import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { CONTRACTS } from "@closari/indexer/testing";
import { fakeRpc } from "@closari/service/testing";
import { loadApiConfig } from "../../src/config.ts";
import { openApi } from "../../src/deps.ts";

const MAIN = join(import.meta.dir, "..", "..", "src", "main.ts");
const run = async (env: Record<string, string>) => {
  const p = Bun.spawn(["bun", "run", MAIN], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { out: out + err, code };
};
const STACK = /\n\s+at /;

describe.skipIf(noPg())("API start-up never leaks the RPC URL (I1)", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("an unreachable RPC: one line, exit 1, no stack, no URL", async () => {
    const secret = `k3y-${Math.random().toString(36).slice(2, 12)}`;
    const r = await run({
      DATABASE_URL: t.url,
      RPC_URL: `http://127.0.0.1:1/v2/${secret}`,
      FACTORY_ADDRESS: CONTRACTS.factory,
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain("api failed to start");
    expect(r.out).not.toContain(secret);
    expect(r.out).not.toContain("127.0.0.1:1");
    expect(r.out).not.toMatch(STACK);
    expect(r.out.trim().split("\n")).toHaveLength(1);
  }, 60_000);

  test("on chain 4663 it starts in no geofence mode but strict", async () => {
    const rpc = fakeRpc({ path: "/v2/k3y" });
    const start = (mode?: string) =>
      run({
        DATABASE_URL: t.url,
        RPC_URL: rpc.url,
        FACTORY_ADDRESS: CONTRACTS.factory,
        ...(mode ? { GEOFENCE_MODE: mode } : {}),
      });
    try {
      for (const mode of [undefined, "header", "off"]) {
        const r = await start(mode);
        expect(r.code).toBe(1);
        expect(r.out).toContain("api refused to start");
        expect(r.out).toContain("GEOFENCE_MODE must be strict on chain 4663");
        expect(r.out).not.toContain("k3y");
      }
      const env = { DATABASE_URL: t.url, RPC_URL: rpc.url, FACTORY_ADDRESS: CONTRACTS.factory };
      const deps = await openApi(loadApiConfig({ ...env, GEOFENCE_MODE: "strict" }), {
        log: () => {},
      });
      expect(deps.chainId).toBe(4_663);
      deps.stop();
      await deps.sql.end({ timeout: 5 });
    } finally {
      rpc.stop();
    }
  }, 60_000);

  test("an unmigrated database: the schema refusal, exit 1, no stack", async () => {
    const d = await freshDatabase({ migrate: false });
    try {
      const r = await run({
        DATABASE_URL: d.url,
        RPC_URL: "http://127.0.0.1:1/v2/never-reached",
        FACTORY_ADDRESS: CONTRACTS.factory,
      });
      expect(r.code).toBe(1);
      expect(r.out).toContain("api refused to start");
      expect(r.out).toContain("start the indexer");
      expect(r.out).not.toMatch(STACK);
    } finally {
      await d.drop();
    }
  }, 60_000);

  test("a bad configuration or an unreachable database: exit 1, no stack, no password", async () => {
    const bad = await run({ DATABASE_URL: "postgres://u:s3cret@127.0.0.1:1/x", RPC_URL: "" });
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("RPC_URL");
    expect(bad.out).not.toMatch(STACK);
    expect(bad.out).not.toContain("s3cret");
    const down = await run({
      DATABASE_URL: "postgres://u:s3cret@127.0.0.1:1/x",
      RPC_URL: "http://127.0.0.1:1/v2/never-reached",
      FACTORY_ADDRESS: CONTRACTS.factory,
    });
    expect(down.code).toBe(1);
    expect(down.out).toContain("api failed to start");
    expect(down.out).not.toMatch(STACK);
    expect(down.out).not.toContain("s3cret");
  }, 60_000);
});
