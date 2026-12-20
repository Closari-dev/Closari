import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { alertStore, getState, setState } from "../src/index.ts";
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
      code: "i1",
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
