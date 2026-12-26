// One word for a check from outside the host (infra/README.md, "The check from outside"). The services on the host tell time by
// their nodes' blocks, and only while they run: a dead keeper beside a node that stands still is silence. This compares with
// the wall clock, on every request.
import { type AlertCode, MOCK_CHAIN_ID } from "@closari/service";
import { MONITOR_STALE_S } from "./monitor-watch.ts";

/** The newest block of the API's own node, and the newest one that is indexed, may be this old. */
export const HEAD_OLD_S = 120;
export const INDEX_OLD_S = 300;

/** Critical for whoever reads them once, and open for the 48 hours that a planned change waits, for a day after a void by the
 *  guardian or a closing of the deposits, or until somebody has looked up a stock's ex-days: a check that fails all that time would hide a real fault. They have their own post, and stand in `alerts.open`. */
const NEWS: ReadonlySet<string> = new Set<AlertCode>([
  "timelockProposed",
  "guardianVoid",
  "depositsClosed",
  "stepListEnded",
  "multiplierChanged",
]);

/** "ok", or everything that is wrong, separated by commas: `headOld`, `indexOld`, `monitorStale` and the codes of the open
 *  critical alerts, except NEWS. */
export function healthOf(o: {
  now: number;
  chainId: number;
  /** The time of the node's newest block; null: it did not answer. */
  headAt: number | null;
  /** The time of the newest indexed block; null: there is none. */
  indexedAt: number | null;
  runs: { checks: number | null; timelock: number | null };
  open: { code: string; severity: string }[];
}): string {
  const older = (at: number | null, seconds: number) => at === null || o.now - at > seconds;
  // anvil's clock is whatever somebody set it to.
  const keepsTime = o.chainId !== MOCK_CHAIN_ID;
  const wrong = new Set<string>();
  if (o.headAt === null || (keepsTime && older(o.headAt, HEAD_OLD_S))) wrong.add("headOld");
  if (o.indexedAt === null || (keepsTime && older(o.indexedAt, INDEX_OLD_S))) wrong.add("indexOld");
  if (older(o.runs.checks, MONITOR_STALE_S) || older(o.runs.timelock, MONITOR_STALE_S))
    wrong.add("monitorStale");
  for (const a of o.open) if (a.severity === "critical" && !NEWS.has(a.code)) wrong.add(a.code);
  return wrong.size === 0 ? "ok" : [...wrong].join(",");
}
