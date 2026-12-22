import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { jsonSafe } from "./codec.ts";
import * as schema from "./schema/index.ts";

export type Sql = postgres.Sql;
export type Db = PostgresJsDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * One pool per process. bytea comes back as Buffer, numeric and int8 as strings (the column types convert).
 *
 * CAUTION: `drizzle()` edits the postgres.js client it is given, so the raw `sql` returned here is not stock:
 *  - timestamp, timestamptz and date values come back as strings (use `fromTs`), and a `Date` parameter for one throws;
 *  - jsonb/json parameters are not serialized: pass text and cast (`jsonb`).
 * And postgres.js 4 sends parameters without a type: Postgres gives each the type of its place in the query.
 *  - A bigint beside an integer is an integer too, so a large one fails there (use `numeric`).
 *  - Where nothing gives a type the parameter is text, and a Buffer is garbled without an error (cast it, `::bytea`).
 * Raw queries should write times, JSON and large integers through `tsParam`, `jsonb` and `numeric` below.
 */
export function openDb(
  url: string,
  opts: { max?: number; app?: string } = {},
): { sql: Sql; db: Db; close(): Promise<void> } {
  const sql = postgres(url, {
    max: opts.max ?? 10,
    onnotice: () => {},
    connection: { application_name: opts.app ?? "closari" },
  });
  return { sql, db: drizzle(sql, { schema }), close: () => sql.end({ timeout: 5 }) };
}

/** A raw-`sql` fragment: JSON text cast to jsonb (bigints become decimal strings). */
export const jsonb = (sql: Sql, v: unknown) => sql`${JSON.stringify(jsonSafe(v))}::jsonb`;
/** A raw-`sql` fragment: a uint256 or int256 as its decimal string cast to numeric. Not a JS number: it can
 *  stringify as "1e+21" or carry a fraction that Postgres rounds without complaint. */
export const numeric = (sql: Sql, v: bigint | string) => sql`${String(v)}::numeric`;
/** A raw-`sql` fragment: a timestamptz from unix seconds or a Date. */
export const tsParam = (sql: Sql, v: Date | number) =>
  sql`to_timestamp(${(v instanceof Date ? v.getTime() / 1000 : v).toString()}::double precision)`;
/** Parses a timestamp string returned by raw `sql` ("2026-12-20 10:00:00.5+00") into a Date. */
export function fromTs(v: string | Date): Date {
  if (v instanceof Date) return v;
  const iso = v.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00");
  const d = new Date(/(?:Z|[+-]\d\d:\d\d)$/.test(iso) ? iso : `${iso}Z`);
  if (Number.isNaN(d.getTime())) throw new RangeError(`bad timestamp ${v}`);
  return d;
}
