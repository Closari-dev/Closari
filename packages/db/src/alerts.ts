import type { AlertRow, AlertStore } from "@closari/service";
import { sql as dsql } from "drizzle-orm";
import type { Sql, Tx } from "./client.ts";
import { jsonSafe } from "./codec.ts";

/** The `alerts` table (spec D27), or the API's own: one row per key; a raise bumps count and last_seen; a raise after
 *  resolution reopens the row with count 1. */
export function alertStore(sql: Sql, table: "alerts" | "api_alerts" = "alerts"): AlertStore {
  return {
    async upsert(a) {
      // drizzle-orm replaces postgres.js's jsonb serializer with a pass-through, so send JSON text and cast.
      const detail = JSON.stringify(jsonSafe(a.detail));
      await sql`insert into ${sql(table)} as a
        (key, code, severity, source, msg, detail, first_seen, last_seen, count)
        values (${a.key}, ${a.code}, ${a.severity}, ${a.source}, ${a.msg}, ${detail}::jsonb, now(), now(), 1)
        on conflict (key) do update set
          code = excluded.code, severity = excluded.severity, msg = excluded.msg, detail = excluded.detail,
          last_seen = now(),
          count = case when a.resolved_at is null then a.count + 1 else 1 end,
          first_seen = case when a.resolved_at is null then a.first_seen else now() end,
          resolved_at = null`;
    },
    async resolve(key) {
      await sql`update ${sql(table)} set resolved_at = now() where key = ${key} and resolved_at is null`;
    },
    async open(source) {
      const rows = await sql<{ key: string }[]>`
        select key from ${sql(table)} where source = ${source} and resolved_at is null order by first_seen, key`;
      return rows.map((r) => r.key);
    },
  };
}

/** The same upsert as `alertStore(sql).upsert`, inside a drizzle transaction: the indexer writes a page's findings
 *  in the page transaction, so a crash after the commit cannot lose them. */
export async function upsertAlertIn(tx: Tx, a: AlertRow): Promise<void> {
  const detail = JSON.stringify(jsonSafe(a.detail));
  await tx.execute(dsql`insert into alerts (key, code, severity, source, msg, detail, first_seen, last_seen, count)
    values (${a.key}, ${a.code}, ${a.severity}, ${a.source}, ${a.msg}, ${detail}::jsonb, now(), now(), 1)
    on conflict (key) do update set
      code = excluded.code, severity = excluded.severity, msg = excluded.msg, detail = excluded.detail,
      last_seen = now(),
      count = case when alerts.resolved_at is null then alerts.count + 1 else 1 end,
      first_seen = case when alerts.resolved_at is null then alerts.first_seen else now() end,
      resolved_at = null`);
}
