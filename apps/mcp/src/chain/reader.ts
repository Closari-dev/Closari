// Recovery mode's view of the chain (spec D31, D33): everything is found from the factory, the market set comes from
// the factory's DayListed logs, an account's markets from Trade logs by owner topic, and state is read live at one
// pinned block. Errors leave as fixed codes only (chainFailure); logs never carry an error text or the RPC URL.
// Bounds: at most `maxInFlight` reads at once, a deadline per log scan, a scan gives up after 3 timeouts in a row, and
// no caller waits longer than `waitMs` for the scan lock or for a read slot.
import {
  clsrStakingAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  isOurStaking,
  marketFactoryAbi,
  proof,
  settlement,
} from "@closari/core";
import { type LogFilter, type Logger, LogPager } from "@closari/service";
import {
  type Abi,
  type Address,
  BaseError,
  type ContractFunctionReturnType,
  ContractFunctionRevertedError,
  decodeEventLog,
  erc20Abi,
  getAbiItem,
  getAddress,
  type Hex,
  type Log,
  type PublicClient,
  pad,
  TimeoutError,
  toEventSelector,
} from "viem";
import { ApiFailure } from "../api/client.ts";
import type { McpConfig } from "../config.ts";
import { MCP_MESSAGES } from "../copy.ts";
import { type ChainContracts, discoverFromPort } from "./discover.ts";
import {
  type ChainLogQuery,
  type ChainPort,
  chainFailure,
  type GasCall,
  type Head,
  type ReadCall,
  viemPort,
} from "./port.ts";

/** The Solidity enum orders, from core (ILMSRMarket.State, IMarketFactory.Kind). */
export const MARKET_STATES = settlement.STATES;
export const MARKET_KINDS = settlement.KINDS;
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
/** The pool at one block, with what an LP exit needs (HousePool.withdrawInstant / requestWithdraw). */
export type PoolView = {
  pool: Address;
  block: bigint;
  /** LP shares held (balanceOf), in the pool token's base units. */
  balance: bigint;
  decimals: number;
  owedWithdrawal: bigint;
  navInstant: bigint;
  totalSupply: bigint;
  freeCash: bigint;
  queuedAssetsEstimate: bigint;
  /** freeCash − queuedAssetsEstimate, floored at 0: queued exits rank ahead, so this is what instant exits may take. */
  instantAvailable: bigint;
  /** limits().exitFeeBps: charged on instant exits only (rounded up); queued exits pay none. */
  exitFeeBps: number;
  /** processQueue pays queued requests only while this is 0. */
  tradedLiveMarkets: bigint;
  /** The oldest queued request has matured (payable at the next processQueue). */
  maturedQueuePending: boolean;
};
export type InstantQuote = { gross: bigint; fee: bigint; assets: bigint; fits: boolean };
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
/** A read without its block: the reader pins it. */
export type PinnedRead = Omit<ReadCall, "blockNumber">;
export type ReaderOptions = {
  initialSpan?: bigint;
  maxSpan?: bigint;
  /** Per eth_getLogs call; a scan gives up after 3 timeouts in a row. Default 15 s. */
  pageTimeoutMs?: number;
  /** Per scan (the factory's DayListed, or an account's Trade logs). Default 60 s. */
  scanDeadlineMs?: number;
  /** Reads in flight at once, across every caller of this reader. Default 8. */
  maxInFlight?: number;
  /** The longest wait for the scan lock or for a read slot; past it the call fails with CHAIN_UNAVAILABLE, so one
   *  slow scan cannot hold every other caller. Default 30 s. */
  waitMs?: number;
  /** The pager's wait before it gives up on a single block. */
  sleep?: (ms: number) => Promise<void>;
  /** Accounts whose Trade scan is cached (the oldest is dropped past this). */
  maxAccounts?: number;
};

export const MAX_TIMEOUTS = 3;
/** ReaderOptions.waitMs's default. */
export const WAIT_MS = 30_000;
const BPS = 10_000n;
const DAY_LISTED = getAbiItem({ abi: marketFactoryAbi, name: "DayListed" });
const TRADE = getAbiItem({ abi: iLMSRMarketAbi, name: "Trade" });
const TRADE_TOPIC = toEventSelector(TRADE);
const market = (address: Address) => ({ address, abi: iLMSRMarketAbi }) as const;
const nameOf = <T extends readonly string[]>(names: T, i: number) =>
  (names[i] ?? "UNKNOWN") as T[number] | "UNKNOWN";
const blockOf = (at: Head | bigint) => (typeof at === "bigint" ? at : at.number);
const unavailable = () => new ApiFailure("CHAIN_UNAVAILABLE", MCP_MESSAGES.CHAIN_UNAVAILABLE, 0);

/** HousePool.withdrawInstant's arithmetic: gross = shares × navInstant / totalSupply (floor), fee = gross ×
 *  exitFeeBps / 10,000 (rounded up), assets = gross − fee. The call reverts InsufficientFreeCash when assets exceed
 *  instantAvailable (then requestWithdraw is the way out) and Slippage below minAssets. No freeze applies to exits. */
export function instantWithdrawQuote(p: PoolView, shares: bigint): InstantQuote {
  if (p.totalSupply === 0n) return { gross: 0n, fee: 0n, assets: 0n, fits: false };
  const gross = (shares * p.navInstant) / p.totalSupply;
  const fee = (gross * BigInt(p.exitFeeBps) + BPS - 1n) / BPS;
  const assets = gross - fee;
  return { gross, fee, assets, fits: assets <= p.instantAvailable };
}

/** A small semaphore: at most `max` calls of `run` in flight. A caller that waits longer than `waitMs` for a slot leaves
 *  the queue and fails with CHAIN_UNAVAILABLE; a slot is handed only to a caller still waiting. */
class Limiter {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(
    private readonly max: number,
    private readonly waitMs: number,
  ) {}
  async run<T>(f: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      const got = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          const i = this.waiting.indexOf(take);
          if (i >= 0) this.waiting.splice(i, 1);
          resolve(false);
        }, this.waitMs);
        const take = () => {
          clearTimeout(timer);
          resolve(true);
        };
        this.waiting.push(take);
      });
      if (!got) throw unavailable();
    } else this.active += 1;
    try {
      return await f();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}

const isTimeout = (e: unknown) =>
  e instanceof TimeoutError ||
  (e instanceof BaseError && e.walk((x) => x instanceof TimeoutError) !== null);

class ScanDeadline extends Error {
  constructor() {
    super("chain scan deadline");
    this.name = "ScanDeadline";
  }
}

/** Ten days at five blocks a second. */
const TRADED_FOR_BLOCKS = 4_320_000n;

type AccountScan = { to: bigint; seen: Map<Address, bigint> };

export class ChainReader {
  private contractsP: Promise<ChainContracts> | null = null;
  private chainIdV: number | null = null;
  /** Market → the block of its DayListed log. */
  private readonly marketSet = new Map<Address, bigint>();
  private scannedTo: bigint | null = null;
  private daySpan: bigint | undefined;
  private tradeSpan: bigint | undefined;
  private readonly accounts = new Map<Address, AccountScan>();
  private lock: Promise<void> = Promise.resolve();
  private readonly pagerLog: Logger;
  private readonly limiter: Limiter;
  /** The port with reads limited: every read of this reader, discovery included, goes through it. */
  private readonly p: ChainPort;

  constructor(
    port: ChainPort,
    readonly factory: Address,
    readonly startBlock: bigint,
    private readonly log: Logger,
    private readonly o: ReaderOptions = {},
  ) {
    this.factory = getAddress(factory);
    this.limiter = new Limiter(o.maxInFlight ?? 8, o.waitMs ?? WAIT_MS);
    this.p = {
      getBlock: () => port.getBlock(),
      read: <T>(c: ReadCall) => this.limiter.run(() => port.read<T>(c)),
      code: (a, block) => this.limiter.run(() => port.code(a, block)),
      getLogs: (q) => port.getLogs(q),
      estimateGas: (tx) => port.estimateGas(tx),
      chainId: () => port.chainId(),
    };
    // The pager logs viem's short message; drop it, so no provider text reaches the log.
    this.pagerLog = (level, msg, f = {}) => {
      const { error: _drop, ...rest } = f;
      log(level, msg, rest);
    };
  }

  /** The latest block. */
  head(): Promise<Head> {
    return this.guard("head", () => this.p.getBlock());
  }

  /** core's proof.ChainReader over this reader's port (Chainlink settlement spec C21: level 2, the latest block).
   *  Its reads go through the same limiter as every other read. The port turns every error into a fixed code; a
   *  failure the port marked `absent` (core's isRevert on the original error: the contract's own revert, never a gas
   *  cap) is handed back as a contract revert, which the verifier reads as an absent round. Every other failure stays
   *  a failed read, so the checks that needed it are not run. */
  proofReader(): proof.ChainReader {
    const client = {
      readContract: async (c: ReadCall) => {
        try {
          return await this.p.read(c);
        } catch (e) {
          if (e instanceof ApiFailure && e.details?.absent === true)
            throw new ContractFunctionRevertedError({
              abi: [],
              functionName: c.functionName,
              message: "execution reverted",
            });
          throw e;
        }
      },
      getBlockNumber: async () => (await this.p.getBlock()).number,
    } as unknown as PublicClient;
    return proof.viemChainReader(client, false);
  }

  chainId(): Promise<number> {
    return this.guard("chainId", async () => {
      this.chainIdV ??= await this.p.chainId();
      return this.chainIdV;
    });
  }

  /** discoverAll from the factory, read once per process. While staking is not deployed its address is looked at again on
   *  every call, so this server needs no restart when it is. */
  contracts(): Promise<ChainContracts> {
    return this.guard("contracts", async () => {
      const known = await this.discovered();
      if (known.clsr !== null || !isOurStaking(known.staking, await this.p.code(known.staking)))
        return known;
      this.contractsP = null;
      return this.discovered();
    });
  }

  private discovered(): Promise<ChainContracts> {
    if (!this.contractsP) {
      const p = discoverFromPort(this.p, this.factory);
      this.contractsP = p;
      p.catch(() => {
        if (this.contractsP === p) this.contractsP = null;
      });
    }
    return this.contractsP;
  }

  /** Every market the factory listed (DayListed), scanned from the start block to the head; later calls scan only
   *  the new range. */
  markets(): Promise<ReadonlySet<Address>> {
    return this.guard("markets", async () => {
      const h = await this.p.getBlock();
      await this.serial(() => this.scanMarkets(h.number));
      return new Set(this.marketSet.keys());
    });
  }

  async isMarket(address: Address): Promise<boolean> {
    return (await this.markets()).has(getAddress(address));
  }

  /** What has been scanned: for closari_recovery_info. */
  scanned(): ScanInfo {
    return { fromBlock: this.startBlock, toBlock: this.scannedTo, markets: this.marketSet.size };
  }

  /** The markets the account traded in up to `at` (default: the head): Trade logs with topic1 = owner of the
   *  listed markets. A market listed or
   *  first traded after `at` is left out (a lagging head never reads a market that does not exist yet). Sorted. */
  accountMarkets(account: Address, at?: Head): Promise<Address[]> {
    return this.guard("accountMarkets", async () =>
      this.marketsOf(getAddress(account), at ?? (await this.p.getBlock())),
    );
  }

  /** config() and state() at one block (the head when `at` is not given). */
  market(address: Address, at?: Head): Promise<MarketView> {
    return this.guard("market", async () => {
      const h = at ?? (await this.p.getBlock());
      return this.readMarket(getAddress(address), h);
    });
  }

  /** config(), state(), shares(account, i) for i < n and claimable(account), all at one block. */
  position(account: Address, address: Address, at?: Head): Promise<MarketPosition> {
    return this.guard("position", async () => {
      const h = at ?? (await this.p.getBlock());
      return this.readPosition(getAddress(account), getAddress(address), h);
    });
  }

  /** position() for every market of the account, all at one head block. */
  positions(account: Address): Promise<{ head: Head; positions: MarketPosition[] }> {
    return this.guard("positions", async () => {
      const a = getAddress(account);
      const h = await this.p.getBlock();
      const ms = await this.marketsOf(a, h);
      const positions = await Promise.all(ms.map((m) => this.readPosition(a, m, h)));
      return { head: h, positions };
    });
  }

  /** The pool at one block: balanceOf, decimals, owedWithdrawal, navInstant, totalSupply, freeCash,
   *  queuedAssetsEstimate, limits().exitFeeBps, tradedLiveMarkets and maturedQueuePending. */
  pool(account: Address, at?: Head): Promise<PoolView> {
    return this.guard("pool", async () => {
      const { pool } = await this.contracts();
      const h = at ?? (await this.p.getBlock());
      const a = getAddress(account);
      const r = <T>(functionName: string, args?: readonly unknown[]) =>
        this.p.read<T>({
          address: pool,
          abi: housePoolAbi,
          functionName,
          args,
          blockNumber: h.number,
        });
      const [
        balance,
        decimals,
        owedWithdrawal,
        navInstant,
        totalSupply,
        freeCash,
        queuedAssetsEstimate,
        limits,
        tradedLiveMarkets,
        maturedQueuePending,
      ] = await Promise.all([
        r<bigint>("balanceOf", [a]),
        r<number>("decimals"),
        r<bigint>("owedWithdrawal", [a]),
        r<bigint>("navInstant"),
        r<bigint>("totalSupply"),
        r<bigint>("freeCash"),
        r<bigint>("queuedAssetsEstimate"),
        r<readonly [number, number, number]>("limits"),
        r<bigint>("tradedLiveMarkets"),
        r<boolean>("maturedQueuePending"),
      ]);
      return {
        pool,
        block: h.number,
        balance,
        decimals: Number(decimals),
        owedWithdrawal,
        navInstant,
        totalSupply,
        freeCash,
        queuedAssetsEstimate,
        instantAvailable: freeCash > queuedAssetsEstimate ? freeCash - queuedAssetsEstimate : 0n,
        exitFeeBps: Number(limits[2]),
        tradedLiveMarkets,
        maturedQueuePending,
      };
    });
  }

  /** Staking's matureOf and pendingOf, and the staked token's decimals, at one block; null while the staking contract is
   *  not deployed. */
  staking(account: Address, at?: Head): Promise<StakingView | null> {
    return this.guard("staking", async () => {
      const { staking, clsr } = await this.contracts();
      const h = at ?? (await this.p.getBlock());
      if (clsr === null || !isOurStaking(staking, await this.p.code(staking, h.number)))
        return null;
      const a = getAddress(account);
      const s = { address: staking, abi: clsrStakingAbi, blockNumber: h.number } as const;
      const [mature, pendingOf, decimals] = await Promise.all([
        this.p.read<bigint>({ ...s, functionName: "matureOf", args: [a] }),
        this.p.read<readonly [bigint, bigint]>({ ...s, functionName: "pendingOf", args: [a] }),
        this.p.read<number>({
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

  /** Any other view call, pinned to a block (a Head or a block number); errors mapped like every other read. */
  read<T>(call: PinnedRead, at: Head | bigint): Promise<T> {
    return this.guard("read", () =>
      this.p.read<T>({ ...call, abi: call.abi as Abi, blockNumber: blockOf(at) }),
    );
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
      const [gross, fee] = await this.p.read<readonly [bigint, bigint]>({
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
    return this.guard("estimateGas", () => this.p.estimateGas(tx));
  }

  private async marketsOf(account: Address, h: Head): Promise<Address[]> {
    const seen = await this.serial(async () => {
      await this.scanMarkets(h.number);
      return this.scanAccount(account, h.number);
    });
    return [...seen]
      .filter(([m, traded]) => {
        const listed = this.marketSet.get(m);
        return listed !== undefined && listed <= h.number && traded <= h.number;
      })
      .map(([m]) => m)
      .sort();
  }

  private async readMarket(address: Address, h: Head): Promise<MarketView> {
    const m = { ...market(address), blockNumber: h.number };
    const [config, state] = await Promise.all([
      this.p.read<MarketConfig>({ ...m, functionName: "config" }),
      this.p.read<number>({ ...m, functionName: "state" }),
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
      this.p.read<bigint>({ ...m, functionName: "claimable", args: [account] }),
    ]);
    const shares = await Promise.all(
      Array.from({ length: Number(view.config.n) }, (_, i) =>
        this.p.read<bigint>({ ...m, functionName: "shares", args: [account, i] }),
      ),
    );
    return { ...view, account, shares, claimable };
  }

  /** A pager whose getLogs times out per call and fails the scan at the third timeout in a row. `stop()` makes an
   *  abandoned pager (past the scan deadline) fail at its next call instead of calling the RPC again. */
  private pager(filter: LogFilter, span: bigint | undefined, topic1?: Hex) {
    const callMs = this.o.pageTimeoutMs ?? 15_000;
    let timeouts = 0;
    let stopped = false;
    const getLogs = async (q: ChainLogQuery) => {
      if (stopped) throw unavailable();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const call = this.p.getLogs(topic1 ? { ...q, topic1 } : q);
      call.catch(() => {}); // a late answer after the timeout is dropped
      try {
        const logs = await Promise.race([
          call,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new TimeoutError({ body: { method: "eth_getLogs" }, url: "rpc" })),
              callMs,
            );
          }),
        ]);
        timeouts = 0;
        return logs;
      } catch (e) {
        if (!isTimeout(e)) throw e;
        timeouts += 1;
        if (timeouts >= MAX_TIMEOUTS) throw unavailable();
        throw e; // a paging error: the pager halves and retries
      } finally {
        clearTimeout(timer);
      }
    };
    const pager = new LogPager({
      getLogs: (q) => getLogs(q as ChainLogQuery),
      filters: [filter],
      initialSpan: span ?? this.o.initialSpan,
      maxSpan: this.o.maxSpan,
      timeoutMs: callMs * 2, // our own per-call timeout answers first
      log: this.pagerLog,
      sleep: this.o.sleep,
    });
    return {
      pager,
      stop: () => {
        stopped = true;
      },
    };
  }

  /** Pages from `from` to `head` within the scan deadline; `take` keeps each page's logs and its end block. A
   *  failed scan keeps what it already took and resets the span to the pager's default. */
  private async scan(
    { pager, stop }: { pager: LogPager; stop: () => void },
    from: bigint,
    head: bigint,
    take: (logs: Log[], to: bigint) => void,
  ): Promise<void> {
    const end = Date.now() + (this.o.scanDeadlineMs ?? 60_000);
    try {
      await this.pages(pager, from, head, end, take);
    } catch (e) {
      stop();
      throw e;
    }
  }

  private async pages(
    pager: LogPager,
    from: bigint,
    head: bigint,
    end: number,
    take: (logs: Log[], to: bigint) => void,
  ): Promise<void> {
    while (from <= head) {
      const left = end - Date.now();
      if (left <= 0) throw new ScanDeadline();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const page = pager.page(from, head);
      page.catch(() => {}); // the pager may still settle after the deadline
      try {
        const p = await Promise.race([
          page,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new ScanDeadline()), left);
          }),
        ]);
        take(p.logs, p.to);
        from = p.to + 1n;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  private async scanMarkets(head: bigint): Promise<void> {
    const from = this.scannedTo === null ? this.startBlock : this.scannedTo + 1n;
    if (from > head) return;
    const paging = this.pager(
      { name: "dayListed", address: [this.factory], events: [DAY_LISTED] },
      this.daySpan,
    );
    try {
      await this.scan(paging, from, head, (logs, to) => {
        for (const l of logs) this.addDay(l);
        this.scannedTo = to;
      });
      this.daySpan = paging.pager.span;
    } catch (e) {
      this.daySpan = undefined;
      throw e;
    }
  }

  private addDay(l: Log) {
    if (getAddress(l.address) !== this.factory) return;
    const block = l.blockNumber ?? 0n;
    try {
      const d = decodeEventLog({ abi: [DAY_LISTED], data: l.data, topics: l.topics as [Hex] });
      for (const m of d.args?.markets ?? []) {
        const a = getAddress(m);
        const was = this.marketSet.get(a);
        if (was === undefined || block < was) this.marketSet.set(a, block);
      }
    } catch {
      this.log("warn", "chain DayListed log not decoded", { block });
    }
  }

  private async scanAccount(account: Address, head: bigint): Promise<Map<Address, bigint>> {
    const scan = this.accounts.get(account) ?? { to: this.startBlock - 1n, seen: new Map() };
    this.accounts.delete(account); // re-inserted last: the map's order is the eviction order
    this.accounts.set(account, scan);
    const max = this.o.maxAccounts ?? 1_000;
    while (this.accounts.size > max) {
      const oldest = this.accounts.keys().next().value as Address;
      this.accounts.delete(oldest);
    }
    const from = scan.to + 1n;
    if (from > head) return scan.seen;
    const topic1 = pad(account.toLowerCase() as Hex, { size: 32 });
    // Only of listed markets, which marketsOf has just scanned up to `head`: public RPCs refuse a request without addresses. A
    // market trades for a few days at most (a long weekend), so one that was listed long before `from` has nothing new.
    const markets = [...this.marketSet]
      .filter(([, listed]) => listed + TRADED_FOR_BLOCKS >= from)
      .map(([m]) => m);
    if (markets.length === 0) {
      scan.to = head;
      return scan.seen;
    }
    const paging = this.pager(
      { name: "trades", address: markets, events: [TRADE] },
      this.tradeSpan,
      topic1,
    );
    try {
      await this.scan(paging, from, head, (logs, to) => {
        for (const l of logs) {
          if (l.topics[0] !== TRADE_TOPIC || l.topics[1]?.toLowerCase() !== topic1) continue;
          const m = getAddress(l.address);
          const block = l.blockNumber ?? 0n;
          const was = scan.seen.get(m);
          if (was === undefined || block < was) scan.seen.set(m, block);
        }
        scan.to = to;
      });
      this.tradeSpan = paging.pager.span;
    } catch (e) {
      this.tradeSpan = undefined;
      throw e;
    }
    return scan.seen;
  }

  /** One scan at a time: the caches are shared by every request. A caller waits at most `waitMs` for the scan before
   *  it, then fails with CHAIN_UNAVAILABLE without running; the queue stays in order, since the next caller still waits
   *  for the scan that is running. `lock` never rejects. */
  private async serial<T>(f: () => Promise<T>): Promise<T> {
    const before = this.lock;
    let release = () => {};
    const done = new Promise<void>((r) => {
      release = r;
    });
    this.lock = before.then(() => done);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const turn = await Promise.race([
      before.then(() => true),
      new Promise<false>((r) => {
        timer = setTimeout(() => r(false), this.o.waitMs ?? WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (!turn) {
      release(); // this caller never runs: its turn passes as soon as the scan before it ends
      throw unavailable();
    }
    try {
      return await f();
    } finally {
      release();
    }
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
