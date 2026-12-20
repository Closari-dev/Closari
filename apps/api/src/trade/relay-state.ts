// The relay kill switch and its revert counter, kept in service_state so a restart cannot lose them (spec §8.4).
import { alertStore, getState, type Sql, setState } from "@closari/db";
import type { AlertBook } from "@closari/service";

export const RELAY_PAUSED = "relay.paused";
/** Consecutive reverted relays since the last mined one, the last pause or the last resume. */
export const RELAY_REVERTS = "relay.reverts";
export const AUTO_PAUSE_PREFIX = "relayAutoPaused";

export const relayPaused = async (sql: Sql): Promise<boolean> =>
  (await getState<boolean>(sql, RELAY_PAUSED)) === true;

export const relayReverts = async (sql: Sql): Promise<number> =>
  Number((await getState<number>(sql, RELAY_REVERTS)) ?? 0);

/** One more consecutive revert, atomically; returns the new count. */
export async function bumpReverts(sql: Sql): Promise<number> {
  const [row] = await sql<{ value: number }[]>`
    insert into service_state (key, value, updated_at) values (${RELAY_REVERTS}, '1'::jsonb, now())
    on conflict (key) do update
      set value = to_jsonb(coalesce((service_state.value #>> '{}')::int, 0) + 1), updated_at = now()
    returning value`;
  return Number(row?.value ?? 1);
}

export const resetReverts = (sql: Sql): Promise<void> => setState(sql, RELAY_REVERTS, 0);

/** Pauses relaying and resets the counter; with an AlertBook it also raises relayAutoPaused:<reason>. */
export async function pauseRelay(
  sql: Sql,
  alerts?: AlertBook,
  reason = "manual",
  detail: Record<string, unknown> = {},
): Promise<void> {
  await setState(sql, RELAY_PAUSED, true);
  await resetReverts(sql);
  await alerts?.raise(
    AUTO_PAUSE_PREFIX,
    `${AUTO_PAUSE_PREFIX}:${reason}`,
    "warn",
    "relaying paused automatically",
    { reason, ...detail },
  );
}

/** Resumes relaying: clears the flag, resets the counter and resolves every open relayAutoPaused:* alert. */
export async function resumeRelay(sql: Sql): Promise<void> {
  await setState(sql, RELAY_PAUSED, false);
  await resetReverts(sql);
  const store = alertStore(sql);
  for (const key of await store.open("api"))
    if (key.startsWith(`${AUTO_PAUSE_PREFIX}:`)) await store.resolve(key);
}
