import type { proof } from "@closari/core";
import type { Db, Sql, StreamMessage, Tx } from "@closari/db";
import type { AlertBook, AlertCode, Logger, ServiceContracts } from "@closari/service";
import type { Address, Hex } from "viem";
import type { IndexerConfig } from "./config.ts";
import type { Decoded, Known } from "./decode.ts";
import type { Reader } from "./reader.ts";
import type { TickerBook } from "./tickers.ts";

/** An alert that is due: raised with the page that found it, or by the monitor. */
export type Finding = {
  code: AlertCode;
  key: string;
  msg: string;
  detail?: Record<string, unknown>;
  /** News, not a state: posted once and not again every hour while the alert is open. */
  once?: boolean;
};

export type Touched = {
  assets: Set<Address>;
  days: Set<number>;
  markets: Set<Address>;
  positions: Set<string>;
  pnl: Set<string>;
  pnlMarkets: Set<Address>;
  claims: Set<string>;
  settlements: Set<string>;
  requests: Set<bigint>;
  builders: Set<string>;
  builderMarkets: Set<Address>;
  poolBlocks: Set<number>;
};
export const newTouched = (): Touched => ({
  assets: new Set(),
  days: new Set(),
  markets: new Set(),
  positions: new Set(),
  pnl: new Set(),
  pnlMarkets: new Set(),
  claims: new Set(),
  settlements: new Set(),
  requests: new Set(),
  builders: new Set(),
  builderMarkets: new Set(),
  poolBlocks: new Set(),
});

export type DeriveStep = {
  name: string;
  prefetch?(pc: PageCtx, events: Decoded[]): Promise<void>;
  apply(tx: Tx, pc: PageCtx, events: Decoded[]): Promise<void>;
};
export type Job = {
  name: string;
  everyMs: number;
  run(ix: IndexerCtx): Promise<void>;
  /** Runs on its own loop in startMonitor, so a slow run (many RPC reads) never delays the other jobs. */
  ownLoop?: boolean;
};

/** The monitor's loops whose end would be silent. */
export const MONITOR_PARTS = ["checks", "timelock"] as const;
export type MonitorPart = (typeof MONITOR_PARTS)[number];

export type IndexerCtx = {
  cfg: IndexerConfig;
  db: Db;
  sql: Sql;
  chainId: number;
  contracts: ServiceContracts;
  reader: Reader;
  /** Feed and token reads for the round evidence and its verification (spec §11.4, §11.5). */
  evidence: proof.ChainReader;
  /** The primary RPC serves historical state: bundles are verified at level 3, else level 2. */
  archive: boolean;
  known: Known;
  tickers: TickerBook;
  log: Logger;
  alerts: AlertBook;
  /** Tells the outside service that this loop of the monitor completed a run. */
  beat?: (part: MonitorPart) => void;
  /** Derived-data steps run after the handlers in the page transaction (Task 5 onwards). */
  derive: DeriveStep[];
  /** Runs before ingestion each tick (Task 5: the reconciler). "skip": ingest nothing this tick (try again next). */
  // biome-ignore lint/suspicious/noConfusingVoidType: a hook that returns nothing (an async function) is a plain hook
  beforeIngest: ((ix: IndexerCtx) => Promise<void | "skip">)[];
  jobs: Job[];
  /** Markets traded since the monitor's last run: the monitor drains it (a tick never clears it). */
  recentTrades: Set<Address>;
  /** `secondaryDown`: a second RPC is configured but did not answer (so no gap can be measured). */
  heads: {
    primary: bigint;
    secondary: bigint | null;
    secondaryDown?: boolean;
    apart?: number | null;
  };
};

export type PageCtx = {
  ix: IndexerCtx;
  reader: Reader;
  headers: Map<number, { hash: Hex; timestamp: number }>;
  touched: Touched;
  notes: StreamMessage[];
  findings: Finding[];
  /** Trade owners per market in this page (Resolved/Voided read their claimable). */
  pageOwners: Map<Address, Set<Address>>;
  /** Markets each builder traded on in this page, and the markets distributed in it (BuilderClaimed reads both). */
  pageBuilders: Map<Address, Set<Address>>;
  pageDistributed: Set<Address>;
  /** Reads that depend on log order, taken in prefetch (log order) and used by apply, keyed `tx:logIndex`: the
   *  result of an event never depends on where the page boundaries fall, and no RPC runs in the transaction. */
  claimables: Map<string, Record<string, string>>;
  builderFlags: Map<string, Record<string, boolean>>;
};

export function tsOf(pc: PageCtx, block: number): Date {
  const h = pc.headers.get(block);
  if (!h) throw new Error(`no header for block ${block}`);
  return new Date(h.timestamp * 1_000);
}
