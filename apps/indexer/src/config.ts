import {
  type AlertWebhooks,
  alertWebhooks,
  envReader,
  heartbeatUrl,
  LOG_ADDRESSES_MAX,
  LOG_SPAN_MAX,
  ServiceConfigError,
} from "@closari/service";
import type { Address } from "viem";

export type IndexerConfig = {
  databaseUrl: string;
  rpcUrl: string;
  rpcUrl2?: string;
  factory: Address;
  startBlock: bigint;
  confirmations: number;
  reorgWindow: number;
  pollMs: number;
  logSpanInitial: bigint;
  logSpanMax: bigint;
  /** Addresses in one request for logs. Public RPCs take 10. */
  logAddressesMax: number;
  rpcBatchSize: number;
  rpcConcurrency: number;
  launchDate?: string;
  /** The last day (ET) on which the timelock's delay may be under 48 hours: `timelock.finalDelayBy` of the launch
   *  manifest. */
  timelockFinalDelayBy?: string;
  alertWebhooks: AlertWebhooks;
  heartbeatUrl?: string;
  lagAlertBlocks: number;
  /** Unset: from the pool's own limit (reserveAlertBps). */
  reservedAlertBps?: number;
  /** The monitor's own timer (spec §7), default 15 s. */
  monitorEveryMs: number;
  assetsConfig?: string;
  /** The primary RPC serves historical state (M8 D32): settlement bundles are then checked at level 3. Unset: probed
   *  at start-up. */
  rpcArchive?: boolean;
};

const isDay = (s: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toJSON()?.slice(0, 10) === s;

/** Spec §10.1. Secrets (DATABASE_URL, the ALERT_WEBHOOK_URL variables, HEARTBEAT_URL, RPC URLs with keys) never appear in messages. */
export function loadIndexerConfig(env: Record<string, string | undefined>): IndexerConfig {
  const r = envReader(env);
  const databaseUrl = r.postgres("DATABASE_URL");
  const rpcUrl = r.req("RPC_URL");
  const f = r.req("FACTORY_ADDRESS");
  const factory = f ? r.addr("FACTORY_ADDRESS", f) : ("0x" as Address);
  const sb = r.req("START_BLOCK");
  if (sb && !/^\d+$/.test(sb)) r.problems.push("START_BLOCK must be a whole number");
  const launchDate = r.str("LAUNCH_DATE");
  if (launchDate && !/^\d{4}-\d{2}-\d{2}$/.test(launchDate))
    r.problems.push("LAUNCH_DATE must be YYYY-MM-DD");
  const finalDelayBy = r.str("TIMELOCK_FINAL_DELAY_BY");
  if (finalDelayBy && !isDay(finalDelayBy))
    r.problems.push("TIMELOCK_FINAL_DELAY_BY must be a day, YYYY-MM-DD");
  const archive = r.str("RPC_ARCHIVE");
  if (archive !== undefined && archive !== "true" && archive !== "false")
    r.problems.push("RPC_ARCHIVE must be true or false");
  const cfg: IndexerConfig = {
    databaseUrl,
    rpcUrl,
    rpcUrl2: r.str("RPC_URL_SECONDARY"),
    factory,
    startBlock: /^\d+$/.test(sb) ? BigInt(sb) : 0n,
    confirmations: r.int("CONFIRMATIONS", 0),
    reorgWindow: r.int("REORG_WINDOW", 64, 1),
    pollMs: r.int("POLL_MS", 1_000, 50),
    logSpanInitial: r.big("LOG_SPAN_INITIAL", 2_000n) ?? 2_000n,
    logSpanMax: r.big("LOG_SPAN_MAX", LOG_SPAN_MAX) ?? LOG_SPAN_MAX,
    logAddressesMax: r.int("LOG_ADDRESSES_MAX", LOG_ADDRESSES_MAX, 1),
    rpcBatchSize: r.int("RPC_BATCH_SIZE", 100, 1),
    rpcConcurrency: r.int("RPC_CONCURRENCY", 8, 1),
    launchDate,
    timelockFinalDelayBy: finalDelayBy,
    alertWebhooks: alertWebhooks(r),
    heartbeatUrl: heartbeatUrl(r),
    lagAlertBlocks: r.int("LAG_ALERT_BLOCKS", 300, 1),
    reservedAlertBps: env.RESERVED_ALERT_BPS ? r.int("RESERVED_ALERT_BPS", 3_500) : undefined,
    monitorEveryMs: r.int("MONITOR_INTERVAL_MS", 15_000, 1_000),
    assetsConfig: r.str("ASSETS_CONFIG"),
    rpcArchive: archive === "true" ? true : archive === "false" ? false : undefined,
  };
  if (cfg.logSpanInitial < 1n || cfg.logSpanInitial > cfg.logSpanMax)
    r.problems.push("LOG_SPAN_INITIAL must be between 1 and LOG_SPAN_MAX");
  if (r.problems.length) throw new ServiceConfigError("indexer", r.problems);
  return cfg;
}
