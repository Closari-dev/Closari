import { alertStore, openDb, SCHEMA_VERSION, type Sql, schemaVersion } from "@closari/db";
import {
  AlertBook,
  buildId,
  connectRead,
  createAlerts,
  discoverAll,
  jsonLogger,
  type Logger,
  type ServiceContracts,
} from "@closari/service";
import type { PublicClient } from "viem";
import { type ApiChain, rpcChain } from "./chain.ts";
import type { ApiConfig } from "./config.ts";
import { API_VERSION, type Meta } from "./envelope.ts";
import type { Guard } from "./procs/registry.ts";

export type ApiDeps = {
  cfg: ApiConfig;
  sql: Sql;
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
  build: string;
  /** Services added by later tasks (USDG state, relay, keys, stream), keyed by name. */
  services: Record<string, unknown>;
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

/** meta on every response: indexed block (cached 1 s) and head (the chain's 250 ms cache). */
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
  const rc = await connectRead({ rpcUrl: cfg.rpcUrl, rpcBatchSize: cfg.rpcBatchSize });
  const contracts = await discoverAll(rc.client, cfg.factory);
  const chain = rpcChain(rc.client, contracts);
  const sink = createAlerts({ log, webhookUrl: cfg.alertWebhookUrl });
  return {
    cfg,
    sql: h.sql,
    chainId: rc.chainId,
    contracts,
    chain,
    client: rc.client,
    log,
    alerts: new AlertBook(sink, alertStore(h.sql), "api", log),
    guards: [],
    meta: metaFn(h.sql, chain, rc.chainId),
    now: () => Math.floor(Date.now() / 1_000),
    build: buildId(),
    services: {},
  };
}
