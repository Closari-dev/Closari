import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { AGGREGATE_FROM } from "../../src/aggregate.ts";
import { firstCatchUpChecks } from "../../src/indexer.ts";
import { checkMeta, MetaMismatchError, resetChainTables } from "../../src/meta.ts";
import { A, SCENARIO as S, seedScenario, stubReader, testCtx } from "../support/index.ts";

const MAIN = join(import.meta.dir, "..", "..", "src", "main.ts");
const run = async (args: string[], env: Record<string, string>) => {
  const p = Bun.spawn(["bun", "run", MAIN, ...args], {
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

describe.skipIf(noPg())("start-up (spec §6.2)", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("the earliest run records the deployment; a different chain, factory or start block refuses", async () => {
    const want = { chainId: 31337, factory: A(0xf1), startBlock: 5n, contracts: {} };
    expect(await checkMeta(t.db, want)).toBe("created");
    expect(await checkMeta(t.db, want)).toBe("ok");
    await expect(checkMeta(t.db, { ...want, chainId: 4663 })).rejects.toBeInstanceOf(
      MetaMismatchError,
    );
    await expect(checkMeta(t.db, { ...want, factory: A(0xf2) })).rejects.toBeInstanceOf(
      MetaMismatchError,
    );
    await expect(checkMeta(t.db, { ...want, startBlock: 6n })).rejects.toThrow(/--reset/);
  });

  test("staking that is deployed later is accepted once; another token, or none any more, is another deployment", async () => {
    const d = await freshDatabase();
    try {
      const of = (clsr: string | null) => ({
        chainId: 4663,
        factory: A(0xf1),
        startBlock: 5n,
        contracts: { staking: A(0x57), clsr },
      });
      const stored = async () =>
        (await d.sql`select contracts from indexer_meta where id = 1`)[0]?.contracts;
      expect(await checkMeta(d.db, of(null))).toBe("created");
      expect(await checkMeta(d.db, of(null))).toBe("ok");
      expect(await stored()).toEqual({ staking: A(0x57), clsr: null });
      expect(await checkMeta(d.db, of(A(0xc1)))).toBe("ok");
      expect(await stored()).toEqual({ staking: A(0x57), clsr: A(0xc1) });
      expect(await checkMeta(d.db, of(A(0xc1).toLowerCase()))).toBe("ok");
      for (const other of [A(0xc2), null])
        await expect(checkMeta(d.db, of(other))).rejects.toBeInstanceOf(MetaMismatchError);
      expect(await stored()).toEqual({ staking: A(0x57), clsr: A(0xc1) });
    } finally {
      await d.drop();
    }
  });

  test("no AssetSet after the initial catch-up raises noAssets (critical)", async () => {
    const ix = await testCtx(t, stubReader());
    await firstCatchUpChecks(ix);
    const [a] = await t.sql`select code, severity, resolved_at from alerts where key = 'noAssets'`;
    expect(a).toEqual({ code: "noAssets", severity: "critical", resolved_at: null });
  });

  test("an AssetSet in the data clears noAssets", async () => {
    const d = await freshDatabase();
    try {
      const ix = await seedScenario(d);
      await ix.alerts.raise("noAssets", "noAssets", "x");
      await firstCatchUpChecks(ix);
      const [a] =
        await d.sql`select resolved_at is not null as resolved from alerts where key = 'noAssets'`;
      expect(a?.resolved).toBe(true);
    } finally {
      await d.drop();
    }
  });

  test("--reset's tables: chain tables, indexer alerts and the halt flag go; API tables stay", async () => {
    const d = await freshDatabase();
    try {
      const ix = await seedScenario(d);
      await ix.alerts.raise("noAssets", "noAssets", "m");
      await d.sql`insert into service_state (key, value) values ('indexer.halted', '{"block":1}')`;
      await d.sql`insert into service_state (key, value) values ('relay.paused', 'false')`;
      await d.sql`insert into api_keys (key_hash, key_prefix) values ('\\x01', 'cls_abcd')`;
      await resetChainTables(d.sql);
      for (const tb of ["trades", "markets", "indexer_cursor", "block_hashes", "indexer_meta"])
        expect((await d.sql.unsafe(`select count(*)::int as n from ${tb}`))[0]?.n).toBe(0);
      expect((await d.sql`select count(*)::int as n from alerts`)[0]?.n).toBe(0);
      expect((await d.sql`select key from service_state order by 1`).map((r) => r.key)).toEqual([
        AGGREGATE_FROM, // price_1m still shows the trades that are gone: its refresh is due
        "relay.paused",
      ]);
      expect((await d.sql`select count(*)::int as n from api_keys`)[0]?.n).toBe(1);
    } finally {
      await d.drop();
    }
  });

  test("a database with a migration this build does not know: one clear line, exit 1, no stack", async () => {
    const d = await freshDatabase();
    try {
      await d.sql`insert into closari_migrations (id, tag) values (999, '0999_from_the_future')`;
      const env = {
        DATABASE_URL: d.url,
        RPC_URL: "http://127.0.0.1:1",
        FACTORY_ADDRESS: S.c.factory,
        START_BLOCK: "1",
      };
      const r = await run([], env);
      expect(r.code).toBe(1);
      expect(r.out).toContain("does not know");
      expect(r.out).not.toMatch(/\n\s+at /);
      const r2 = await run(["--reset"], env);
      expect(r2.code).toBe(1);
      expect(r2.out).toContain("does not know");
      expect(r2.out).not.toMatch(/\n\s+at /);
    } finally {
      await d.drop();
    }
  });

  test("an unreachable RPC: one line, exit 1, no stack and no URL with its key", async () => {
    const key = `k3y${crypto.randomUUID().replaceAll("-", "")}`;
    const env = {
      DATABASE_URL: t.url,
      RPC_URL: `http://127.0.0.1:1/v2/${key}`,
      FACTORY_ADDRESS: S.c.factory,
      START_BLOCK: "1",
    };
    for (const args of [[], ["--resync-from", "1"]]) {
      const r = await run(args, env);
      expect(r.code).toBe(1);
      expect(r.out).toContain("indexer failed to start");
      expect(r.out).toContain("HTTP request failed.");
      expect(r.out).not.toContain(key);
      expect(r.out).not.toContain("127.0.0.1:1");
      expect(r.out.trim().split("\n")).toHaveLength(1);
    }
  }, 60_000);

  test("a bad configuration exits 1 with the problems, not a stack", async () => {
    const r = await run([], {
      DATABASE_URL: "postgres://u:s3cret@127.0.0.1:1/x",
      RPC_URL: "",
      START_BLOCK: "",
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain("START_BLOCK is required");
    expect(r.out).not.toContain("s3cret");
    expect(r.out).not.toMatch(/\n\s+at /);
  });
});
