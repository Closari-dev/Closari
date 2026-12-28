import {
  alertStore,
  CHANNEL,
  type Listener,
  type ListenerEvents,
  openDb,
  openListener,
  SCHEMA_VERSION,
  type Sql,
  schemaVersion,
} from "@closari/db";
import {
  AlertBook,
  buildId,
  connectRead,
  createAlerts,
  discoverAll,
  jsonLogger,
  LIVE_CHAIN_ID,
  type Logger,
  RealClock,
  rpcHttp,
  type ServiceContracts,
  safeErrorText,
} from "@closari/service";
import type { Address, PublicClient } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { type ApiChain, rpcChain } from "./chain.ts";
import { type ApiConfig, assertLiveSettings } from "./config.ts";
import { API_VERSION, type Meta } from "./envelope.ts";
import { KeyService } from "./keys.ts";
import { RateLimiter, rateGuard } from "./limits.ts";
import { WATCH_EVERY_MS, watchMonitor } from "./monitor-watch.ts";
import type { Guard } from "./procs/registry.ts";
import { ownClientOf, paceReads } from "./reads.ts";
import { RelayService, SWEEP_EVERY_MS } from "./trade/relay.ts";
import { TxSender } from "./trade/sender.ts";
import { UsdgService } from "./trade/usdg.ts";

const ZERO = "0x0000000000000000000000000000000000000000" as Address;
/** Keys unused for 90 days are purged hourly. */
const KEY_PURGE_EVERY_MS = 3_600_000;
/** D37: an intent is kept until its deadline and purged an hour after it. */
const PURGE_EVERY_MS = 600_000;

export type ApiDeps = {
  cfg: ApiConfig;
  sql: Sql;
  /** Opens a connection of its own that listens for the indexer's notifications (the stream hub's). */
  listen(on: ListenerEvents): Listener;
  chainId: number;
  contracts: ServiceContracts;
  chain: ApiChain;
  client?: PublicClient;
  log: Logger;
  alerts: AlertBook;
  /** Run before every procedure (Task 11 adds the rate limiter). */
  guards: Guard[];
  meta(): Promise<Meta>;
  now(): number;
  /** Real time in unix seconds, also when this server's clock is wrong. Absent: `now`. */
  realTime?: () => number;
  build: string;
  /** Services added by later tasks (USDC state, relay, keys, stream), keyed by name. */
  services: Record<string, unknown>;
  /** Stops the background timers (USDC probe, intent purge). The database pool is closed separately. */
  stop(): void;
};

export class SchemaTooOldError extends Error {
  constructor(have: number) {
    super(
      `database schema ${have} is older than ${SCHEMA_VERSION}: start the indexer (it migrates) first`,
    );
    this.name = "SchemaTooOldError";
  }
}

/** D49: the API never migrates; it refuses an older schema. */
export async function checkSchema(sql: Sql): Promise<number> {
  const v = await schemaVersion(sql);
  if (v < SCHEMA_VERSION) throw new SchemaTooOldError(v);
  return v;
}

/** meta on every response: indexed block (cached 1 s) and head (shared for half a second). */
export function metaFn(sql: Sql, chain: ApiChain, chainId: number): () => Promise<Meta> {
  let cursor: { at: number; v: number | null } = { at: 0, v: null };
  return async () => {
    if (Date.now() - cursor.at > 1_000) {
      const [c] = await sql<
        { block: string }[]
      >`select block::text from indexer_cursor where stream = 'main'`;
      cursor = { at: Date.now(), v: c ? Number(c.block) : null };
    }
    const head = await chain
      .head()
      .then((h) => Number(h.number))
      .catch(() => null);
    return { apiVersion: API_VERSION, chainId, indexedBlock: cursor.v, headBlock: head };
  };
}

export async function openApi(cfg: ApiConfig, opts: { log?: Logger } = {}): Promise<ApiDeps> {
  const log = opts.log ?? jsonLogger();
  const h = openDb(cfg.databaseUrl, { max: 10, app: "closari-api" });
  await checkSchema(h.sql);
  const rc = await connectRead({
    rpcUrl: cfg.rpcUrl,
    rpcBatchSize: cfg.rpcBatchSize,
    impatient: true,
  });
  assertLiveSettings(cfg, rc.chainId);
  const contracts = await discoverAll(rc.client, cfg.factory);
  // From here on every request has its turn. rpcHttp: what it knows of providers' odd answers.
  const node = rpcHttp(cfg.rpcUrl, {
    batchSize: cfg.rpcBatchSize,
    retryCount: 0,
    impatient: true,
    timeoutMs: 5_000,
  });
  const client = paceReads(node, rc.client.chain, cfg.rpcMaxPerSecond);
  const own = ownClientOf(client);
  const chain = rpcChain(client, contracts);
  const sink = createAlerts({ log, webhooks: cfg.alertWebhooks });
  const timers: ReturnType<typeof setInterval>[] = [];
  const clock = new RealClock({ urls: [cfg.rpcUrl] });
  if (rc.chainId === LIVE_CHAIN_ID) {
    await clock.refresh();
    const t = setInterval(() => void clock.refresh(), 60_000);
    t.unref?.();
    timers.push(t);
  }
  const deps: ApiDeps = {
    cfg,
    sql: h.sql,
    listen: (on) => openListener(cfg.databaseUrl, CHANNEL, on, { app: "closari-api-stream" }),
    chainId: rc.chainId,
    contracts,
    chain,
    client,
    log,
    alerts: new AlertBook(sink, alertStore(h.sql, "api_alerts"), "api", log),
    guards: [],
    meta: metaFn(h.sql, chain, rc.chainId),
    now: () => Math.floor(Date.now() / 1_000),
    realTime: () => clock.seconds(),
    build: buildId(),
    services: {},
    stop() {
      (deps.services.usdg as UsdgService | undefined)?.stop();
      for (const t of timers) clearInterval(t);
    },
  };
  const usdg = new UsdgService({
    client: own,
    usdg: contracts.usdg,
    chainId: rc.chainId,
    sql: h.sql,
    alerts: deps.alerts,
    log,
    // The probe reads authorizationState(relayer, 0x0): the address only, the key stays in the config.
    probe: cfg.relayerPrivateKey ? privateKeyToAddress(cfg.relayerPrivateKey) : ZERO,
    override: { name: cfg.usdgEip712Name, version: cfg.usdgEip712Version },
  });
  await usdg.init();
  usdg.start();
  deps.services.usdg = usdg;
  if (cfg.relayerPrivateKey)
    deps.services.relay = new RelayService(
      deps,
      new TxSender({
        client: own,
        key: cfg.relayerPrivateKey,
        gasMarginBps: cfg.gasMarginBps,
        maxGas: cfg.relayMaxGas,
        maxFeeGwei: cfg.maxFeeGwei,
      }),
    );
  const relay = deps.services.relay as RelayService | undefined;
  if (relay) {
    // Rows left `sent` by an earlier run (or a lost receipt) are resolved now and then every minute.
    const sweep = () =>
      relay.sweep().catch((e) => log("warn", "relay sweep failed", { error: safeErrorText(e) }));
    await sweep();
    const t = setInterval(sweep, SWEEP_EVERY_MS);
    t.unref?.();
    timers.push(t);
  }
  const purge = setInterval(() => {
    h.sql`delete from trade_intents where expires_at < now() - interval '1 hour'`.catch((e) =>
      log("warn", "intent purge failed", { error: safeErrorText(e) }),
    );
  }, PURGE_EVERY_MS);
  purge.unref?.();
  timers.push(purge);
  const keys = installAccess(deps);
  // The one-time proxy warning describes this run only.
  await deps.alerts
    .clear("proxyNoRealIp")
    .catch((e) => log("warn", "alert clear failed", { error: safeErrorText(e) }));
  const watch = watchMonitor(deps);
  const monitorWatch = setInterval(() => {
    watch().catch((e) => log("warn", "monitor watch failed", { error: safeErrorText(e) }));
  }, WATCH_EVERY_MS);
  monitorWatch.unref?.();
  timers.push(monitorWatch);
  const keyPurge = setInterval(() => {
    keys.purge().catch((e) => log("warn", "key purge failed", { error: safeErrorText(e) }));
  }, KEY_PURGE_EVERY_MS);
  keyPurge.unref?.();
  timers.push(keyPurge);
  return deps;
}

/** Keys, stake links and the rate-limit guard (Task 11). */
export function installAccess(deps: ApiDeps, limiter = new RateLimiter()): KeyService {
  const keys = new KeyService({
    sql: deps.sql,
    chain: deps.chain,
    client: deps.client,
    chainId: deps.chainId,
    now: deps.now,
    log: deps.log,
  });
  deps.services.keys = keys;
  deps.guards.push(rateGuard(deps, limiter));
  return keys;
}
