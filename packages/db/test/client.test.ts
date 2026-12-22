import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { fromTs, jsonb, numeric, type Sql, schema, tsParam } from "../src/index.ts";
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

describe.skipIf(noPg())("the CAUTION on openDb: how its raw sql treats types", () => {
  let t: TestDb;
  /** A client drizzle never saw: where openDb's differs from it, that is drizzle's doing. */
  let stock: Sql;
  beforeAll(async () => {
    t = await freshDatabase({ migrate: false });
    stock = postgres(t.url, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    await stock?.end({ timeout: 5 });
    await t?.drop();
  });
  const AT = new Date("2026-12-20T10:00:00.500Z");
  const BIG = 2n ** 70n;

  test("drizzle: timestamptz, timestamp and date values come back as strings", async () => {
    const read = (sql: Sql) => sql`select '2026-12-20 10:00:00.5+00'::timestamptz as a,
      '2026-12-20 10:00:00.5'::timestamp as b, '2026-12-20'::date as c`;
    expect((await read(t.sql))[0]).toEqual({
      a: "2026-12-20 10:00:00.5+00",
      b: "2026-12-20 10:00:00.5",
      c: "2026-12-20",
    });
    const [s] = await read(stock);
    expect([s?.a, s?.b, s?.c].every((v) => v instanceof Date)).toBe(true);
  });

  test("drizzle: a Date parameter for a time is refused", async () => {
    await expect(t.sql`select ${AT}::timestamptz as v`.execute()).rejects.toThrow(TypeError);
    await expect(t.sql`select now() > ${AT} as v`.execute()).rejects.toThrow(TypeError);
    expect((await stock`select ${AT}::timestamptz as v`)[0]?.v).toEqual(AT);
  });

  test("drizzle: json is sent as given: text arrives as JSON, an object is refused", async () => {
    const text = JSON.stringify({ a: 1 });
    expect((await t.sql`select ${text}::jsonb as v`)[0]?.v).toEqual({ a: 1 });
    expect((await t.sql`select ${text}::json as v`)[0]?.v).toEqual({ a: 1 });
    await expect(t.sql`select ${{ a: 1 } as never}::jsonb as v`.execute()).rejects.toThrow(
      TypeError,
    );
    // Without drizzle the text is encoded once more and arrives as a JSON string.
    expect((await stock`select ${text}::jsonb as v`)[0]?.v).toBe(text);
  });

  test("a bigint takes the type of its place: whole beside a numeric, too large beside an integer", async () => {
    expect((await t.sql`select ${BIG}::numeric as v`)[0]?.v).toBe(BIG.toString());
    expect((await t.sql`select ${BIG} > 1::numeric as v`)[0]?.v).toBe(true);
    await expect(t.sql`select ${BIG} > 1 as v`.execute()).rejects.toThrow(
      /out of range for type integer/,
    );
    expect((await t.sql`select ${numeric(t.sql, BIG)} > 1 as v`)[0]?.v).toBe(true);
  });

  test("where nothing gives a type a parameter is text: a Buffer needs its cast", async () => {
    const bytes = Buffer.from("ab01", "hex");
    expect((await t.sql`select ${bytes}::bytea as v`)[0]?.v).toEqual(bytes);
    expect(typeof (await t.sql`select ${bytes} as v`)[0]?.v).toBe("string");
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
