// The relay kill switch, kept in api_state so a restart cannot lose it, and the reverted relays in a row, which are read
// from the relays themselves (spec §8.4).
import { alertStore, getApiState, type Sql, setApiState } from "@closari/db";
import type { AlertBook } from "@closari/service";

export const RELAY_PAUSED = "relay.paused";
export const AUTO_PAUSE_PREFIX = "relayAutoPaused";

export const relayPaused = async (sql: Sql): Promise<boolean> =>
  (await getApiState<boolean>(sql, RELAY_PAUSED)) === true;

/** So many of the account's newest relays of the day reverted in a row, `max` at most. A relay that was mined ends the
 *  row; a superseded one is no revert. Counted for the account alone: one person cannot stop relaying for others. */
export async function revertsInARow(
  sql: Sql,
  account: Buffer,
  day: string,
  max: number,
): Promise<number> {
  const rows = await sql<{ status: string }[]>`
    select status from relays where account = ${account} and utc_day = ${day} and status in ('mined', 'reverted')
    order by id desc limit ${max}`;
  const end = rows.findIndex((r) => r.status === "mined");
  return end < 0 ? rows.length : end;
}

/** The accounts behind the newest `n` relays that have an outcome, when all of them reverted; 0 otherwise. */
export async function accountsReverting(sql: Sql, n: number): Promise<number> {
  const [r] = await sql<{ n: number }[]>`
    select case when count(*) = ${n} and bool_and(status = 'reverted') then count(distinct account) else 0 end::int as n
    from (select account, status from relays where status in ('mined', 'reverted') order by id desc limit ${n}) x`;
  return r?.n ?? 0;
}

/** Pauses relaying; with an AlertBook it also raises relayAutoPaused:<reason>. */
export async function pauseRelay(
  sql: Sql,
  alerts?: AlertBook,
  reason = "manual",
  detail: Record<string, unknown> = {},
): Promise<void> {
  await setApiState(sql, RELAY_PAUSED, true);
  await alerts?.raise(
    "relayAutoPaused",
    `${AUTO_PAUSE_PREFIX}:${reason}`,
    "relaying paused automatically",
    { reason, ...detail },
  );
}

/** Resumes relaying: clears the flag and resolves every open relayAutoPaused:* alert. */
export async function resumeRelay(sql: Sql): Promise<void> {
  await setApiState(sql, RELAY_PAUSED, false);
  const store = alertStore(sql, "api_alerts");
  for (const key of await store.open("api"))
    if (key.startsWith(`${AUTO_PAUSE_PREFIX}:`)) await store.resolve(key);
}
