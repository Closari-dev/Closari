import { alertStore } from "@closari/db";
import type { TestDb } from "@closari/db/testing";
import { AlertBook, createAlerts, type ServiceContracts } from "@closari/service";
import type { IndexerConfig } from "../../src/config.ts";
import type { IndexerCtx } from "../../src/context.ts";
import { coreAddresses } from "../../src/events.ts";
import { loadKnown } from "../../src/known.ts";
import type { Reader } from "../../src/reader.ts";
import { TickerBook } from "../../src/tickers.ts";
import { scenarioEvidence } from "./evidence.ts";
import { A } from "./logs.ts";

export const CONTRACTS: ServiceContracts = {
  factory: A(0xf1),
  calendar: A(0xf2),
  allowList: A(0xf3),
  pool: A(0xf4),
  oracle: A(0xf5),
  router: A(0xf6),
  staking: A(0xf8),
  usdg: A(0xf9),
  clsr: A(0xfa),
};

export const TEST_CFG: IndexerConfig = {
  databaseUrl: "unused",
  rpcUrl: "unused",
  factory: CONTRACTS.factory,
  startBlock: 1n,
  confirmations: 0,
  reorgWindow: 64,
  pollMs: 1_000,
  logSpanInitial: 2_000n,
  logSpanMax: 100_000n,
  logAddressesMax: 10,
  rpcBatchSize: 100,
  rpcConcurrency: 4,
  lagAlertBlocks: 300,
  reservedAlertBps: 3_500,
  alertWebhooks: {},
  monitorEveryMs: 15_000,
};

/** An IndexerCtx over a test database and a stub reader (no RPC). */
export async function testCtx(
  t: TestDb,
  reader: Reader,
  over: Partial<IndexerCtx> = {},
): Promise<IndexerCtx> {
  const log = () => {};
  return {
    cfg: TEST_CFG,
    db: t.db,
    sql: t.sql,
    chainId: 31337,
    contracts: CONTRACTS,
    reader,
    known: await loadKnown(t.db, coreAddresses(CONTRACTS)),
    tickers: await TickerBook.load(t.db, {
      chainId: 31337,
      config: new Map(),
      symbol: (x) => reader.symbol(x),
      description: (f) => reader.description(f),
      stockToken: (x) => reader.stockToken(x),
    }),
    log,
    alerts: new AlertBook(createAlerts({ log }), alertStore(t.sql), "indexer", log),
    derive: [],
    beforeIngest: [],
    jobs: [],
    recentTrades: new Set(),
    heads: { primary: 0n, secondary: null },
    evidence: scenarioEvidence(),
    archive: false,
    ...over,
  };
}
