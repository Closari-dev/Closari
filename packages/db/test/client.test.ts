import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { fromTs, jsonb, numeric, schema, tsParam } from "../src/index.ts";
import { freshDatabase, noPg, type TestDb } from "../src/testing.ts";

describe.skipIf(noPg())("raw sql helpers on an openDb client (I-4)", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("a value above 2^63 round-trips through numeric, raw and through a uint column", async () => {
    const v = 2n ** 70n + 12345n;
    const [r] = await t.sql<{ n: string }[]>`select ${numeric(t.sql, v)} as n`;
    expect(BigInt(r?.n ?? "0")).toBe(v);
    const owner = `0x${"11".repeat(20)}` as const;
    await t.db.insert(schema.withdrawRequests).values({
      id: v,
      owner,
      receiver: owner,
      shares: v + 1n,
      requestedAt: new Date(1_800_000_000_000),
      block: 1,
    });
    const [row] = await t.db
      .select()
      .from(schema.withdrawRequests)
      .where(eq(schema.withdrawRequests.id, v));
    expect(row?.shares).toBe(v + 1n);
    expect(row?.requestedAt?.getTime()).toBe(1_800_000_000_000);
  });

  test("jsonb round-trips, bigints as strings", async () => {
    await t.sql`insert into service_state (key, value) values (${"j"}, ${jsonb(t.sql, { a: [1, { b: "x" }], big: 2n ** 70n })})`;
    const [row] = await t.sql<
      { value: unknown }[]
    >`select value from service_state where key = 'j'`;
    expect(row?.value).toEqual({ a: [1, { b: "x" }], big: (2n ** 70n).toString() });
  });

  test("timestamps go in as seconds or a Date and come back as strings that fromTs parses", async () => {
    const [a] = await t.sql<{ t: string }[]>`select ${tsParam(t.sql, 1_800_000_000)} as t`;
    expect(fromTs(a?.t ?? "").getTime()).toBe(1_800_000_000_000);
    const [b] = await t.sql<
      { t: string }[]
    >`select ${tsParam(t.sql, new Date(1_800_000_000_500))} as t`;
    expect(fromTs(b?.t ?? "").getTime()).toBe(1_800_000_000_500);
    expect(fromTs("2026-12-20 10:00:00+00").toISOString()).toBe("2026-12-20T10:00:00.000Z");
  });
});

describe("numeric() accepts only bigint or string", () => {
  test("a JS number is a type error (it can become 1e+21 or round a fraction)", () => {
    // Never called: the point is that this line must not compile without the directive.
    const _typeOnly = (sql: Parameters<typeof numeric>[0]) => {
      // @ts-expect-error a number is not accepted
      numeric(sql, 1e21);
    };
    expect(typeof _typeOnly).toBe("function");
  });
});
