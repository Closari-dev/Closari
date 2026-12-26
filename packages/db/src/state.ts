import type { Sql } from "./client.ts";
import { jsonSafe } from "./codec.ts";

type StateTable = "service_state" | "api_state";

async function get<T>(sql: Sql, table: StateTable, key: string): Promise<T | null> {
  const [row] = await sql<{ value: T }[]>`select value from ${sql(table)} where key = ${key}`;
  return row ? row.value : null;
}
async function set(sql: Sql, table: StateTable, key: string, value: unknown): Promise<void> {
  // drizzle-orm replaces postgres.js's jsonb serializer with a pass-through, so send JSON text and cast.
  const v = JSON.stringify(jsonSafe(value));
  await sql`insert into ${sql(table)} (key, value, updated_at) values (${key}, ${v}::jsonb, now())
    on conflict (key) do update set value = excluded.value, updated_at = now()`;
}

/** The indexer's and the monitor's state. The API may only read it. */
export const getState = <T>(sql: Sql, key: string) => get<T>(sql, "service_state", key);
export const setState = (sql: Sql, key: string, value: unknown) =>
  set(sql, "service_state", key, value);
/** The API's own state: the relay's pause and the USDC probe's result. */
export const getApiState = <T>(sql: Sql, key: string) => get<T>(sql, "api_state", key);
export const setApiState = (sql: Sql, key: string, value: unknown) =>
  set(sql, "api_state", key, value);
