import type { Sql } from "./client.ts";
import { jsonSafe } from "./codec.ts";

export async function getState<T>(sql: Sql, key: string): Promise<T | null> {
  const [row] = await sql<{ value: T }[]>`select value from service_state where key = ${key}`;
  return row ? row.value : null;
}

export async function setState(sql: Sql, key: string, value: unknown): Promise<void> {
  // drizzle-orm replaces postgres.js's jsonb serializer with a pass-through, so send JSON text and cast.
  const v = JSON.stringify(jsonSafe(value));
  await sql`insert into service_state (key, value, updated_at) values (${key}, ${v}::jsonb, now())
    on conflict (key) do update set value = excluded.value, updated_at = now()`;
}
