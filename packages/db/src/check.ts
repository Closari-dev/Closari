// The database part of a service's --check. It only reads, over a connection that Postgres itself keeps from writing.
import { CheckFailure, type SelfCheck } from "@closari/service";
import type { Address } from "viem";
import { openDb, type Sql } from "./client.ts";
import { dbErrorText } from "./error-text.ts";
import { SCHEMA_VERSION, schemaVersion } from "./migrate.ts";
import { API_STATE_TABLES, API_TABLES, CHAIN_TABLES, SHARED_TABLES } from "./tables.ts";

type Rights = { tables: readonly string[]; may: readonly string[] };
const API_OWN = [...API_TABLES, ...API_STATE_TABLES];
const WRITE = ["INSERT", "UPDATE", "DELETE"];
/** What each service does to the tables (drizzle/grants.sql), and what it must not be able to do. */
const RIGHTS: Record<"indexer" | "api", { needs: Rights[]; not: Rights }> = {
  indexer: {
    needs: [
      { tables: [...CHAIN_TABLES, ...SHARED_TABLES], may: ["SELECT", ...WRITE] },
      { tables: CHAIN_TABLES, may: ["TRUNCATE"] },
      { tables: API_OWN, may: ["SELECT"] },
    ],
    not: { tables: API_OWN, may: WRITE },
  },
  api: {
    needs: [
      { tables: [...CHAIN_TABLES, ...API_OWN, ...SHARED_TABLES, "price_1m"], may: ["SELECT"] },
      { tables: API_TABLES, may: WRITE },
      { tables: API_STATE_TABLES, may: ["INSERT", "UPDATE"] },
    ],
    not: { tables: [...CHAIN_TABLES, ...SHARED_TABLES], may: [...WRITE, "TRUNCATE"] },
  },
};

/** The tables on which the user holds, or does not hold, each right: "INSERT on trades". A table that does not exist
 *  counts as one without rights. */
async function rights(sql: Sql, r: Rights, held: boolean): Promise<string[]> {
  const rows = await sql<{ t: string; p: string }[]>`
    select t, p from unnest(${[...r.tables]}::text[]) t cross join unnest(${[...r.may]}::text[]) p
    where coalesce(has_table_privilege(to_regclass(t), p), false) = ${held} order by t, p`;
  return rows.map((x) => `${x.p} on ${x.t}`);
}
const some = (list: string[]) =>
  list.length > 3 ? `${list.slice(0, 3).join(", ")} and ${list.length - 3} more` : list.join(", ");

export async function checkDatabase(
  check: SelfCheck,
  o: {
    url: string;
    service: "indexer" | "api";
    /** What the chain part found. Without it the stored deployment is not compared. */
    deployment?: { chainId: number; factory: Address; startBlock?: bigint };
  },
): Promise<void> {
  const h = openDb(o.url, { max: 1, app: `closari-${o.service}-check`, readOnly: true });
  const part = (what: string, run: (note: (text: string) => void) => Promise<true>) =>
    check.part(what, run, dbErrorText);
  try {
    const open = await part("DATABASE_URL", async (note) => {
      const [me] = await h.sql<{ name: string; super: boolean }[]>`
        select current_user as name, rolsuper as super from pg_roles where rolname = current_user`;
      if (me?.super !== false)
        throw new CheckFailure("it names a superuser; the service has a role of its own");
      note(`user ${me.name}`);
      return true;
    });
    if (!open) return;
    const migrated = await part("the database's schema", async (note) => {
      const v = await schemaVersion(h.sql);
      if (v !== SCHEMA_VERSION)
        throw new CheckFailure(
          `it is version ${v}, this build's is ${SCHEMA_VERSION}${v < SCHEMA_VERSION ? "; run the migrations" : ""}`,
        );
      note(`version ${v}`);
      return true;
    });
    if (!migrated) return;
    await part("the user's rights on the tables", async () => {
      const { needs, not } = RIGHTS[o.service];
      const missing: string[] = [];
      for (const r of needs) missing.push(...(await rights(h.sql, r, false)));
      if (missing.length) throw new CheckFailure(`it lacks ${some(missing)}`);
      const extra = await rights(h.sql, not, true);
      if (extra.length) throw new CheckFailure(`it must not have ${some(extra)}`);
      if (o.service === "indexer") {
        const [s] = await h.sql<{ ok: boolean }[]>`
          select has_schema_privilege('public', 'CREATE') as ok`;
        if (!s?.ok) throw new CheckFailure("it cannot create tables, which the migrations need");
      } else {
        const [s] = await h.sql<{ ok: boolean }[]>`
          select has_sequence_privilege('relays_id_seq', 'USAGE') as ok`;
        if (!s?.ok) throw new CheckFailure("it lacks USAGE on relays_id_seq");
      }
      return true;
    });
    const want = o.deployment;
    if (!want) return;
    await part("the deployment that the database was filled from", async (note) => {
      const [m] = await h.sql<{ chain: number; factory: string; start: string }[]>`
        select chain_id as chain, '0x' || encode(factory, 'hex') as factory, start_block::text as start
        from indexer_meta where id = 1`;
      if (!m) {
        note("none yet");
        return true;
      }
      const problems: string[] = [];
      if (m.chain !== want.chainId) problems.push(`it is of chain ${m.chain}, not ${want.chainId}`);
      if (m.factory !== want.factory.toLowerCase()) problems.push(`it is of factory ${m.factory}`);
      if (want.startBlock !== undefined && BigInt(m.start) !== want.startBlock)
        problems.push(`it starts at block ${m.start}, not ${want.startBlock}`);
      if (problems.length) throw new CheckFailure(problems.join("; "));
      note("the same");
      return true;
    });
  } finally {
    await h.close().catch(() => {});
  }
}
