import { hideUrl, isPostgresUrl, POSTGRES_URL_RULE, ServiceConfigError } from "@closari/service";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { jsonSafe } from "./codec.ts";
import * as schema from "./schema/index.ts";

export type Sql = postgres.Sql;
export type Db = PostgresJsDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** postgres.js 4 guesses at a malformed URL and connects somewhere (see isPostgresUrl), so it never gets one. */
function checked(url: string): string {
  hideUrl(url);
  if (!isPostgresUrl(url))
    throw new ServiceConfigError("database", [`DATABASE_URL ${POSTGRES_URL_RULE}`]);
  return url;
}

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
  /** `readOnly`: Postgres refuses every write on these connections. */
  opts: { max?: number; app?: string; readOnly?: boolean } = {},
): { sql: Sql; db: Db; close(): Promise<void> } {
  const sql = postgres(checked(url), {
    max: opts.max ?? 10,
    onnotice: () => {},
    connection: {
      application_name: opts.app ?? "closari",
      ...(opts.readOnly ? { default_transaction_read_only: true } : {}),
    },
  });
  return { sql, db: drizzle(sql, { schema }), close: () => sql.end({ timeout: 5 }) };
}

/** What a connection opened by `openListener` reports. */
export type ListenerEvents = {
  onNotify(payload: string): void;
  /** The connection closed by itself. It stays closed: whether and when to listen again is up to its owner. */
  onClose(error: Error): void;
};
export type Listener = {
  /** Resolves once the LISTEN is in place; rejects when it could not be placed. */
  ready: Promise<void>;
  /** Drops the connection at once, also one that no longer answers. Nothing is reported after it. */
  end(): Promise<void>;
};

/**
 * LISTEN on `channel` over a connection of its own, outside every pool. postgres.js's own `sql.listen` keeps its
 * connection to itself and reconnects as it sees fit, so one that died in silence could not be ended from outside.
 */
export function openListener(
  url: string,
  channel: string,
  on: ListenerEvents,
  opts: { app?: string } = {},
): Listener {
  let ended = false;
  const sql = postgres(checked(url), {
    max: 1,
    // The library would otherwise replace the connection after 30 to 60 minutes, and notifications with it.
    max_lifetime: null,
    idle_timeout: null,
    fetch_types: false,
    onnotice: () => {},
    onnotify: (_channel, payload) => {
      if (!ended) on.onNotify(payload);
    },
    onclose: (_id, error) => {
      if (!ended) on.onClose(error);
    },
    connection: { application_name: opts.app ?? "closari-listen" },
  });
  const ready = sql`listen ${sql(channel)}`.then(() => {});
  ready.catch(() => {}); // the owner may end it before it waits for it
  return {
    ready,
    end() {
      ended = true;
      return sql.end({ timeout: 0 });
    },
  };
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
