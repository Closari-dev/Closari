import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { alertStore, getState, setState, upsertAlertIn } from "../src/index.ts";
import { freshDatabase, noPg, type TestDb } from "../src/testing.ts";

describe.skipIf(noPg())("alerts and service_state", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("raise bumps the count, resolve closes, a new raise reopens with count 1", async () => {
    const s = alertStore(t.sql);
    const a = {
      key: "i1:0xm",
      code: "i1" as const,
      severity: "critical" as const,
      source: "monitor" as const,
      msg: "I1",
      detail: { cash: 5n },
    };
    await s.upsert(a);
    await s.upsert(a);
    expect(await s.open("monitor")).toEqual(["i1:0xm"]);
    let [row] = await t.sql<
      { count: number; detail: { cash: string } }[]
    >`select count, detail from alerts`;
    expect(row).toEqual({ count: 2, detail: { cash: "5" } });
    await s.resolve("i1:0xm");
    expect(await s.open("monitor")).toEqual([]);
    await s.upsert(a);
    [row] = await t.sql<
      { count: number; detail: { cash: string } }[]
    >`select count, detail from alerts`;
    expect(row?.count).toBe(1);
  });

  test("service_state round-trips JSON with bigints as strings", async () => {
    await setState(t.sql, "usdg", { mode: "eip3009", at: 5n });
    expect(await getState<unknown>(t.sql, "usdg")).toEqual({ mode: "eip3009", at: "5" });
    expect(await getState(t.sql, "missing")).toBeNull();
  });
});

describe.skipIf(noPg())("upsertAlertIn", () => {
  test("writes in a transaction like the store does, and rolls back with it", async () => {
    const t = await freshDatabase();
    try {
      const a = {
        key: "k",
        code: "tickFailed" as const,
        severity: "warn" as const,
        source: "indexer" as const,
        msg: "m",
        detail: { n: 2n ** 70n },
      };
      await t.db.transaction(async (tx) => {
        await upsertAlertIn(tx, a);
        await upsertAlertIn(tx, a);
      });
      const [r] = await t.sql<
        { count: number; detail: { n: string } }[]
      >`select count, detail from alerts`;
      expect(r).toEqual({ count: 2, detail: { n: (2n ** 70n).toString() } });
      await expect(
        t.db.transaction(async (tx) => {
          await upsertAlertIn(tx, { ...a, key: "k2" });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect((await t.sql`select count(*)::int as n from alerts`)[0]?.n).toBe(1);
    } finally {
      await t.drop();
    }
  });
});
