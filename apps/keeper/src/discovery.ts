import {
  type Contracts,
  type GetLogs,
  type LogFilter,
  type Logger,
  LogPager,
  MULTIPLIER_EVENT,
} from "@closari/service";
import {
  type AbiEvent,
  type Address,
  getAbiItem,
  getAddress,
  type Log,
  parseEventLogs,
} from "viem";
import { housePoolAbi, iLMSRMarketAbi, marketFactoryAbi, stockTokenAllowListAbi } from "./abis.ts";

const CORE_EVENTS = [
  getAbiItem({ abi: marketFactoryAbi, name: "DayListed" }),
  getAbiItem({ abi: stockTokenAllowListAbi, name: "AssetSet" }),
  getAbiItem({ abi: housePoolAbi, name: "WithdrawDeferred" }),
] as const;
const MARKET_EVENTS = [
  getAbiItem({ abi: iLMSRMarketAbi, name: "Trade" }),
  getAbiItem({ abi: iLMSRMarketAbi, name: "ClaimDeferred" }),
] as const;
export const DISCOVERY_EVENTS: readonly AbiEvent[] = [
  ...CORE_EVENTS,
  ...MARKET_EVENTS,
  MULTIPLIER_EVENT,
];

export type SeenLog = {
  eventName: string;
  address: Address;
  blockNumber: bigint;
  logIndex: number;
  args: Record<string, unknown>;
};
export type TradeSeen = { market: Address; owner: Address; blockNumber: bigint };
export type MarketDay = { token: Address; dayId: number };

/** Each sync reads this many blocks again. A node behind the one that gave the head answers for blocks it does not have
 *  yet with no logs and no error, and a short reorg moves logs; reading a log twice changes nothing. */
export const REREAD_BLOCKS = 300n;

const ZERO = "0x0000000000000000000000000000000000000000";

/** A change of a stock token's multiplier, by the token's own event. `at`: from when on, in unix seconds. */
export type MultiplierStep = { from: bigint; to: bigint; at: number; block: bigint };

export type DiscoveryOptions = {
  getLogs: GetLogs;
  /** The stock token behind an address of the allow-list; undefined while it is not known. */
  stockToken?: (token: Address) => Address | undefined;
  /** Stocks that are watched whatever the logs say (TOKENS). */
  watched?: readonly Address[];
  initialSpan?: bigint;
  /** Addresses in one request for logs. */
  maxAddresses?: number;
  log?: Logger;
  sleep?: (ms: number) => Promise<void>;
};

/** The core contracts. The markets and the stock tokens follow from their logs (Discovery.follow). */
export const discoveryFilters = (
  c: Pick<Contracts, "factory" | "allowList" | "pool">,
): LogFilter[] => [
  {
    name: "core",
    address: [c.factory, c.allowList, c.pool].map((a) => getAddress(a)),
    events: CORE_EVENTS,
  },
];
const DAY_LISTED = CORE_EVENTS[0];
const ASSET_SET = CORE_EVENTS[1];

/** What the keeper learns from logs (M4 spec §4.2): listing blocks and markets, the allow-list's tokens, traders,
 *  deferred claims and deferred LP receivers. In memory only; a restart rescans from START_BLOCK. */
export class Discovery {
  /** The last block whose logs are applied. */
  cursor: bigint;
  /** Syncs that failed in a row. */
  failures = 0;
  failure: unknown;
  readonly markets = new Map<Address, MarketDay>();
  readonly traders = new Map<Address, Set<Address>>();
  readonly deferredClaims = new Map<Address, Set<Address>>();
  readonly deferredReceivers = new Set<Address>();
  /** Every token ever in an AssetSet, listed or not, with the block of its earliest one: a token taken off the list can
   *  have a day that is not finished. */
  readonly tokens = new Map<Address, bigint>();
  /** Stock token → the changes of its multiplier, oldest first. */
  readonly multiplierSteps = new Map<Address, MultiplierStep[]>();
  /** Trades of known markets that nobody has taken yet. */
  trades: TradeSeen[] = [];
  private readonly start: bigint;
  private readonly factory: Address;
  private readonly allowList: Address;
  private readonly pool: Address;
  private readonly pager: LogPager;
  private target = 0n;
  private running: Promise<void> | null = null;

  constructor(
    c: Pick<Contracts, "factory" | "allowList" | "pool">,
    startBlock: bigint,
    o: DiscoveryOptions,
  ) {
    this.factory = getAddress(c.factory);
    this.allowList = getAddress(c.allowList);
    this.pool = getAddress(c.pool);
    this.start = startBlock;
    this.cursor = startBlock - 1n;
    this.pager = new LogPager({
      ...o,
      filters: discoveryFilters(c),
      follow: (logs) => this.follow(logs, o),
    });
  }

  /** Markets and stock tokens by address, those that this page names too: public RPCs refuse a request for logs without one. */
  private follow(logs: Log[], o: DiscoveryOptions): LogFilter[] {
    const named = parseEventLogs({ abi: [DAY_LISTED, ASSET_SET], logs, strict: true });
    const markets = new Set(this.markets.keys());
    const tokens = new Set([...(o.watched ?? []), ...this.tokens.keys()]);
    for (const l of named) {
      const at = getAddress(l.address);
      if (l.eventName === "DayListed" && at === this.factory)
        for (const m of l.args.markets) if (m !== ZERO) markets.add(getAddress(m));
      if (l.eventName === "AssetSet" && at === this.allowList) tokens.add(getAddress(l.args.token));
    }
    const stocks = [...tokens].flatMap((t) => o.stockToken?.(t) ?? []);
    return [
      { name: "markets", address: [...markets], events: MARKET_EVENTS },
      { name: "stocks", address: [...new Set(stocks)], events: [MULTIPLIER_EVENT] },
    ];
  }

  apply(logs: SeenLog[]): TradeSeen[] {
    const trades: TradeSeen[] = [];
    const sorted = [...logs].sort((a, b) =>
      a.blockNumber === b.blockNumber
        ? a.logIndex - b.logIndex
        : a.blockNumber < b.blockNumber
          ? -1
          : 1,
    );
    for (const l of sorted) {
      const at = getAddress(l.address);
      const a = l.args;
      switch (l.eventName) {
        case "DayListed":
          if (at !== this.factory) break;
          for (const m of (a.markets as Address[]) ?? []) {
            if (m !== ZERO)
              this.markets.set(getAddress(m), {
                token: getAddress(a.token as Address),
                dayId: Number(a.dayId),
              });
          }
          break;
        case "AssetSet":
          if (at === this.allowList) {
            const token = getAddress(a.token as Address);
            const known = this.tokens.get(token);
            if (known === undefined || l.blockNumber < known) this.tokens.set(token, l.blockNumber);
          }
          break;
        case "UIMultiplierUpdated": {
          // Only asked of stock tokens. A page that is read again brings the same change again.
          const steps = this.multiplierSteps.get(at) ?? [];
          const step = {
            from: a.oldMultiplier as bigint,
            to: a.newMultiplier as bigint,
            at: Number(a.at),
            block: l.blockNumber,
          };
          if (!steps.some((s) => s.block === step.block && s.to === step.to)) steps.push(step);
          this.multiplierSteps.set(at, steps);
          break;
        }
        case "Trade":
          if (this.markets.has(at)) {
            const owner = getAddress(a.owner as Address);
            add(this.traders, at, owner);
            trades.push({ market: at, owner, blockNumber: l.blockNumber });
          }
          break;
        case "ClaimDeferred":
          if (this.markets.has(at)) add(this.deferredClaims, at, getAddress(a.account as Address));
          break;
        case "WithdrawDeferred":
          if (at === this.pool) this.deferredReceivers.add(getAddress(a.receiver as Address));
          break;
      }
    }
    // Sorting by block and log index puts every DayListed before the trades that follow it, in the same block too
    // (another transaction later in the listing's block can trade), so no trade of a known market is missed.
    return trades;
  }

  /** Reads the logs up to `head`. A caller waits at most `waitMs`: a long catch-up, or a node that refuses one page
   *  after the other, goes on in the background, one read at a time, while the keeper settles with what is known.
   *  Returns whether everything up to `head` is known. Never throws: see `failures`. */
  async sync(head: bigint, waitMs: number): Promise<boolean> {
    if (head > this.target) this.target = head;
    this.running ??= this.read()
      .then(
        () => {
          this.failures = 0;
        },
        (e) => {
          this.failures += 1;
          this.failure = e;
        },
      )
      .finally(() => {
        this.running = null;
      });
    await Promise.race([this.running, Bun.sleep(waitMs)]);
    return this.cursor >= head;
  }

  private async read(): Promise<void> {
    const again = this.cursor + 1n - REREAD_BLOCKS;
    let from = again > this.start ? again : this.start;
    while (from <= this.target) {
      const page = await this.pager.page(from, this.target);
      this.trades.push(...this.apply(decode(page.logs)));
      // Only what was read: a page that failed leaves the cursor where it was.
      if (page.to > this.cursor) this.cursor = page.to;
      from = page.to + 1n;
    }
  }

  /** The trades seen since the last call. */
  takeTrades(): TradeSeen[] {
    const out = this.trades;
    this.trades = [];
    return out;
  }

  /** Forgets markets: `keep` says of each whether its traders and its deferred claims are still needed. */
  prune(keep: (day: MarketDay, deferred: boolean) => { traders: boolean; market: boolean }): void {
    for (const [m, day] of this.markets) {
      const k = keep(day, this.deferredClaims.has(m));
      if (!k.traders) this.traders.delete(m);
      if (k.market) continue;
      this.markets.delete(m);
      this.deferredClaims.delete(m);
    }
  }
}

/** Logs that do not decode are another contract's: the market filter goes by topic alone. */
function decode(logs: Log[]): SeenLog[] {
  return parseEventLogs({ abi: DISCOVERY_EVENTS, logs, strict: true }).map((l) => ({
    eventName: l.eventName,
    address: l.address,
    blockNumber: l.blockNumber as bigint,
    logIndex: Number(l.logIndex),
    args: l.args as Record<string, unknown>,
  }));
}

function add(map: Map<Address, Set<Address>>, k: Address, v: Address) {
  const s = map.get(k) ?? new Set<Address>();
  s.add(v);
  map.set(k, s);
}
