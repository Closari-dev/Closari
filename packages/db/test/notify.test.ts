import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql as dsql } from "drizzle-orm";
import { CHANNEL, encodeNotify } from "../src/index.ts";
import { freshDatabase, noPg, type TestDb } from "../src/testing.ts";

describe.skipIf(noPg())("NOTIFY inside a transaction", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("listeners see a payload only once the transaction commits", async () => {
    const got: string[] = [];
    const sub = await t.sql.listen(CHANNEL, (p) => got.push(p));
    await t.db
      .transaction(async (tx) => {
        await tx.execute(
          dsql`select pg_notify(${CHANNEL}, ${encodeNotify({ type: "reorg", fromBlock: 1 })})`,
        );
        throw new Error("rollback");
      })
      .catch(() => {});
    await t.db.transaction(async (tx) => {
      await tx.execute(
        dsql`select pg_notify(${CHANNEL}, ${encodeNotify({ type: "reorg", fromBlock: 2 })})`,
      );
      await Bun.sleep(50); // nothing may arrive before the commit: a fixed wait is the only way to see an absence
      expect(got).toEqual([]);
    });
    const until = Date.now() + 5_000;
    while (got.length === 0 && Date.now() < until) await Bun.sleep(10);
    expect(got.map((p) => JSON.parse(p).fromBlock)).toEqual([2]);
    await sub.unlisten();
  });
});
