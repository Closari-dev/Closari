// Recovery mode's view of the chain (spec D31, D33): everything is found from the factory, the market set comes from
// the factory's DayListed logs, an account's markets from Trade logs by owner topic, and state is read live at one
// pinned block. Errors leave as fixed codes only (chainFailure); logs never carry an error text or the RPC URL.
import { clsrStakingAbi, housePoolAbi, iLMSRMarketAbi, marketFactoryAbi } from "@closari/core";
import { type LogFilter, type Logger, LogPager } from "@closari/service";
import {
  type Address,
  type ContractFunctionReturnType,
  decodeEventLog,
  erc20Abi,
  getAbiItem,
  getAddress,
  type Hex,
  type Log,
  pad,
  toEventSelector,
} from "viem";
import type { McpConfig } from "../config.ts";
import { type ChainContracts, discoverFromPort } from "./discover.ts";
import {
  type ChainLogQuery,
  type ChainPort,
  chainFailure,
  type GasCall,
  type Head,
  viemPort,
} from "./port.ts";

export const MARKET_STATES = ["TRADING", "RESOLVED", "VOIDED"] as const;
export const MARKET_KINDS = ["ABOVE", "RANGE", "UPDOWN"] as const;
export type MarketStateName = (typeof MARKET_STATES)[number] | "UNKNOWN";
export type MarketKindName = (typeof MARKET_KINDS)[number] | "UNKNOWN";
/** The market's Config struct (ILMSRMarket.config()): token, dayId, kind, n, edges, createdTs, openTs, haltTs,
 *  closeTs, multiplierSnapshot, bWad, budget, priorWad, baseFeeBps, rampMaxBps. */
export type MarketConfig = ContractFunctionReturnType<typeof iLMSRMarketAbi, "view", "config">;

export type MarketView = {
  market: Address;
  block: bigint;
  /** The pinned block's timestamp (unix seconds). */
  timestamp: number;
  config: MarketConfig;
  state: number;
  stateName: MarketStateName;
  kindName: MarketKindName;
};
export type MarketPosition = MarketView & {
  account: Address;
  /** shares(account, i) for each outcome i < config.n, in base units. */
  shares: bigint[];
  /** claimable(account): includes deferred claims; the chain cannot tell them apart. */
  claimable: bigint;
};
export type PoolView = {
  pool: Address;
  block: bigint;
  /** LP shares held (balanceOf), in the pool token's base units. */
  balance: bigint;
  decimals: number;
  owedWithdrawal: bigint;
  navInstant: bigint;
  totalSupply: bigint;
};
export type StakingView = {
  staking: Address;
  /** The staked token (CLSR). */
  token: Address;
  block: bigint;
  decimals: number;
  mature: bigint;
  pending: bigint;
  pendingSince: number;
};
export type ScanInfo = { fromBlock: bigint; toBlock: bigint | null; markets: number };
export type ReaderOptions = {
  initialSpan?: bigint;
  maxSpan?: bigint;
  /** Per-page eth_getLogs timeout. */
  pageTimeoutMs?: number;
  /** The pager's wait before it gives up on a single block. */
  sleep?: (ms: number) => Promise<void>;
  /** Accounts whose Trade scan is cached (the oldest is dropped past this). */
  maxAccounts?: number;
};

const DAY_LISTED = getAbiItem({ abi: marketFactoryAbi, name: "DayListed" });
const TRADE = getAbiItem({ abi: iLMSRMarketAbi, name: "Trade" });
const TRADE_TOPIC = toEventSelector(TRADE);
const market = (address: Address) => ({ address, abi: iLMSRMarketAbi }) as const;
const nameOf = <T extends readonly string[]>(names: T, i: number) =>
  (names[i] ?? "UNKNOWN") as T[number] | "UNKNOWN";

type AccountScan = { to: bigint; seen: Set<Address> };

export class ChainReader {
  private contractsP: Promise<ChainContracts> | null = null;
  private chainIdV: number | null = null;
  private readonly marketSet = new Set<Address>();
  private scannedTo: bigint | null = null;
  private daySpan: bigint | undefined;
  private tradeSpan: bigint | undefined;
  private readonly accounts = new Map<Address, AccountScan>();
  private lock: Promise<unknown> = Promise.resolve();
  private readonly pagerLog: Logger;

  constructor(
    private readonly port: ChainPort,
    readonly factory: Address,
    readonly startBlock: bigint,
    private readonly log: Logger,
    private readonly o: ReaderOptions = {},
  ) {
    this.factory = getAddress(factory);
    // The pager logs viem's short message; drop it, so no provider text reaches the log.
    this.pagerLog = (level, msg, f = {}) => {
      const { error: _drop, ...rest } = f;
      log(level, msg, rest);
    };
  }

  /** The latest block. */
  head(): Promise<Head> {
    return this.guard("head", () => this.port.getBlock());
  }

  chainId(): Promise<number> {
    return this.guard("chainId", async () => {
      this.chainIdV ??= await this.port.chainId();
      return this.chainIdV;
    });
  }

  /** discoverAll from the factory, read once per process. */
  contracts(): Promise<ChainContracts> {
    return this.guard("contracts", () => {
      if (!this.contractsP) {
        const p = discoverFromPort(this.port, this.factory);
        this.contractsP = p;
        p.catch(() => {
          if (this.contractsP === p) this.contractsP = null;
        });
      }
      return this.contractsP;
    });
  }

  /** Every market the factory listed (DayListed), scanned from the start block to the head; later calls scan only
   *  the new range. */
  markets(): Promise<ReadonlySet<Address>> {
    return this.guard("markets", async () => {
      const h = await this.port.getBlock();
      await this.serial(() => this.scanMarkets(h.number));
      return new Set(this.marketSet);
    });
  }

  async isMarket(address: Address): Promise<boolean> {
    return (await this.markets()).has(getAddress(address));
  }

  /** What has been scanned: for closari_recovery_info. */
  scanned(): ScanInfo {
    return { fromBlock: this.startBlock, toBlock: this.scannedTo, markets: this.marketSet.size };
  }

  /** The markets the account traded in: Trade logs with topic1 = owner from any address, kept only when the address
   *  is a listed market (a spoofed log from another contract is dropped, M5a D10). Sorted. */
  accountMarkets(account: Address, at?: Head): Promise<Address[]> {
    return this.guard("accountMarkets", async () =>
      this.marketsOf(getAddress(account), at ?? (await this.port.getBlock())),
    );
  }

  /** config() and state() at one block (the head when `at` is not given). */
  market(address: Address, at?: Head): Promise<MarketView> {
    return this.guard("market", async () => {
      const h = at ?? (await this.port.getBlock());
      return this.readMarket(getAddress(address), h);
    });
  }

  /** config(), state(), shares(account, i) for i < n and claimable(account), all at one block. */
  position(account: Address, address: Address, at?: Head): Promise<MarketPosition> {
    return this.guard("position", async () => {
      const h = at ?? (await this.port.getBlock());
      return this.readPosition(getAddress(account), getAddress(address), h);
    });
  }

  /** position() for every market of the account, all at one head block. */
  positions(account: Address): Promise<{ head: Head; positions: MarketPosition[] }> {
    return this.guard("positions", async () => {
      const a = getAddress(account);
      const h = await this.port.getBlock();
      const ms = await this.marketsOf(a, h);
      const positions = await Promise.all(ms.map((m) => this.readPosition(a, m, h)));
      return { head: h, positions };
    });
  }

  /** The pool's balanceOf, decimals, owedWithdrawal, navInstant and totalSupply at one block. */
  pool(account: Address, at?: Head): Promise<PoolView> {
    return this.guard("pool", async () => {
      const { pool } = await this.contracts();
      const h = at ?? (await this.port.getBlock());
      const a = getAddress(account);
      const r = <T>(functionName: string, args?: readonly unknown[]) =>
        this.port.read<T>({
          address: pool,
          abi: housePoolAbi,
          functionName,
          args,
          blockNumber: h.number,
        });
      const [balance, decimals, owedWithdrawal, navInstant, totalSupply] = await Promise.all([
        r<bigint>("balanceOf", [a]),
        r<number>("decimals"),
        r<bigint>("owedWithdrawal", [a]),
        r<bigint>("navInstant"),
        r<bigint>("totalSupply"),
      ]);
      return {
        pool,
        block: h.number,
        balance,
        decimals: Number(decimals),
        owedWithdrawal,
        navInstant,
        totalSupply,
      };
    });
  }

  /** Staking's matureOf and pendingOf, and the staked token's decimals, at one block. */
  staking(account: Address, at?: Head): Promise<StakingView> {
    return this.guard("staking", async () => {
      const { staking, clsr } = await this.contracts();
      const h = at ?? (await this.port.getBlock());
      const a = getAddress(account);
      const s = { address: staking, abi: clsrStakingAbi, blockNumber: h.number } as const;
      const [mature, pendingOf, decimals] = await Promise.all([
        this.port.read<bigint>({ ...s, functionName: "matureOf", args: [a] }),
        this.port.read<readonly [bigint, bigint]>({ ...s, functionName: "pendingOf", args: [a] }),
        this.port.read<number>({
          address: clsr,
          abi: erc20Abi,
          functionName: "decimals",
          blockNumber: h.number,
        }),
      ]);
      return {
        staking,
        token: clsr,
        block: h.number,
        decimals: Number(decimals),
        mature,
        pending: pendingOf[0],
        pendingSince: Number(pendingOf[1]),
      };
    });
  }

  /** quoteSell(outcome, shares, account) → (gross, fee), at `blockNumber` or the latest block. */
  quoteSell(
    address: Address,
    outcome: number,
    shares: bigint,
    account: Address,
    blockNumber?: bigint,
  ): Promise<{ gross: bigint; fee: bigint }> {
    return this.guard("quoteSell", async () => {
      const [gross, fee] = await this.port.read<readonly [bigint, bigint]>({
        ...market(getAddress(address)),
        functionName: "quoteSell",
        args: [outcome, shares, getAddress(account)],
        blockNumber,
      });
      return { gross, fee };
    });
  }

  /** eth_estimateGas from `from`. A decoded revert is SIMULATION_REVERTED; anything else CHAIN_UNAVAILABLE. */
  estimateGas(tx: GasCall): Promise<bigint> {
    return this.guard("estimateGas", () => this.port.estimateGas(tx));
  }

  private async marketsOf(account: Address, h: Head): Promise<Address[]> {
    const seen = await this.serial(async () => {
      await this.scanMarkets(h.number);
      return this.scanAccount(account, h.number);
    });
    return [...seen].filter((m) => this.marketSet.has(m)).sort();
  }

  private async readMarket(address: Address, h: Head): Promise<MarketView> {
    const m = { ...market(address), blockNumber: h.number };
    const [config, state] = await Promise.all([
      this.port.read<MarketConfig>({ ...m, functionName: "config" }),
      this.port.read<number>({ ...m, functionName: "state" }),
    ]);
    return {
      market: address,
      block: h.number,
      timestamp: h.timestamp,
      config,
      state: Number(state),
      stateName: nameOf(MARKET_STATES, Number(state)),
      kindName: nameOf(MARKET_KINDS, Number(config.kind)),
    };
  }

  private async readPosition(account: Address, address: Address, h: Head) {
    const m = { ...market(address), blockNumber: h.number };
    const [view, claimable] = await Promise.all([
      this.readMarket(address, h),
      this.port.read<bigint>({ ...m, functionName: "claimable", args: [account] }),
    ]);
    const shares = await Promise.all(
      Array.from({ length: Number(view.config.n) }, (_, i) =>
        this.port.read<bigint>({ ...m, functionName: "shares", args: [account, i] }),
      ),
    );
    return { ...view, account, shares, claimable };
  }

  private pager(filter: LogFilter, span: bigint | undefined, getLogs: ChainPort["getLogs"]) {
    return new LogPager({
      getLogs: (q) => getLogs(q as ChainLogQuery),
      filters: [filter],
      initialSpan: span ?? this.o.initialSpan,
      maxSpan: this.o.maxSpan,
      timeoutMs: this.o.pageTimeoutMs,
      log: this.pagerLog,
      sleep: this.o.sleep,
    });
  }

  private async scanMarkets(head: bigint): Promise<void> {
    let from = this.scannedTo === null ? this.startBlock : this.scannedTo + 1n;
    if (from > head) return;
    const pager = this.pager(
      { name: "dayListed", address: [this.factory], events: [DAY_LISTED] },
      this.daySpan,
      (q) => this.port.getLogs(q),
    );
    try {
      while (from <= head) {
        const p = await pager.page(from, head);
        for (const l of p.logs) this.addDay(l);
        this.scannedTo = p.to;
        from = p.to + 1n;
      }
    } finally {
      this.daySpan = pager.span;
    }
  }

  private addDay(l: Log) {
    if (getAddress(l.address) !== this.factory) return;
    try {
      const d = decodeEventLog({ abi: [DAY_LISTED], data: l.data, topics: l.topics as [Hex] });
      for (const m of d.args?.markets ?? []) this.marketSet.add(getAddress(m));
    } catch {
      this.log("warn", "chain DayListed log not decoded", { block: l.blockNumber });
    }
  }

  private async scanAccount(account: Address, head: bigint): Promise<Set<Address>> {
    const scan = this.accounts.get(account) ?? { to: this.startBlock - 1n, seen: new Set() };
    this.accounts.delete(account); // re-inserted last: the map's order is the eviction order
    this.accounts.set(account, scan);
    const max = this.o.maxAccounts ?? 1_000;
    while (this.accounts.size > max) {
      const oldest = this.accounts.keys().next().value as Address;
      this.accounts.delete(oldest);
    }
    let from = scan.to + 1n;
    if (from > head) return scan.seen;
    const topic1 = pad(account.toLowerCase() as Hex, { size: 32 });
    const pager = this.pager({ name: "trades", events: [TRADE] }, this.tradeSpan, (q) =>
      this.port.getLogs({ ...q, topic1 }),
    );
    try {
      while (from <= head) {
        const p = await pager.page(from, head);
        for (const l of p.logs)
          if (l.topics[0] === TRADE_TOPIC && l.topics[1]?.toLowerCase() === topic1)
            scan.seen.add(getAddress(l.address));
        scan.to = p.to;
        from = p.to + 1n;
      }
    } finally {
      this.tradeSpan = pager.span;
    }
    return scan.seen;
  }

  /** One scan at a time: the caches are shared by every request. */
  private serial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.lock.then(f, f);
    this.lock = run.catch(() => {});
    return run;
  }

  private async guard<T>(op: string, f: () => Promise<T>): Promise<T> {
    try {
      return await f();
    } catch (e) {
      const failure = chainFailure(e);
      this.log("warn", "chain read failed", {
        op,
        code: failure.code,
        ...(e instanceof Error ? { error: e.name } : {}),
      });
      throw failure;
    }
  }
}

/** The reader when CLOSARI_RPC_URL and CLOSARI_FACTORY are set; otherwise null. Built once per process. */
export function chainReaderFor(cfg: McpConfig, log: Logger, o?: ReaderOptions): ChainReader | null {
  if (!cfg.rpcUrl || !cfg.factory) return null;
  return new ChainReader(viemPort(cfg.rpcUrl), cfg.factory, cfg.startBlock, log, o);
}
