// A fake ChainPort (src/chain/port.ts): reads answer from a table, logs from a list, and every call is recorded.
// No network. Failures are real viem errors carrying a secret-looking URL, so tests can prove it never leaks.
import { iLMSRMarketAbi, marketFactoryAbi } from "@closari/core";
import type { LogQuery } from "@closari/service";
import {
  type Address,
  encodeAbiParameters,
  encodeEventTopics,
  getAbiItem,
  getAddress,
  type Hex,
  HttpRequestError,
  type Log,
  pad,
  RpcRequestError,
  toEventSelector,
} from "viem";
import type { ChainLogQuery, ChainPort, Head, ReadCall } from "../src/chain/port.ts";

export const SECRET_RPC = "https://user:rpc-secret-key@rpc.example.test/v2/rpc-secret-key";
export const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);

export const FACTORY = addr(0xfa);
export const CONTRACTS = {
  factory: FACTORY,
  calendar: addr(0xc1),
  allowList: addr(0xc2),
  pool: addr(0xc3),
  oracle: addr(0xc4),
  router: addr(0xc5),
  staking: addr(0xc7),
  usdg: addr(0xc8),
  clsr: addr(0xc9),
} as const;

const DAY_LISTED = getAbiItem({ abi: marketFactoryAbi, name: "DayListed" });
const TRADE = getAbiItem({ abi: iLMSRMarketAbi, name: "Trade" });

let logIndex = 0;
const baseLog = (address: Address, block: bigint, topics: Hex[], data: Hex): Log =>
  ({
    address,
    topics,
    data,
    blockNumber: block,
    blockHash: pad("0x01", { size: 32 }),
    transactionHash: pad("0x02", { size: 32 }),
    transactionIndex: 0,
    logIndex: logIndex++,
    removed: false,
  }) as Log;

export function dayListedLog(
  block: bigint,
  markets: Address[],
  o: { factory?: Address; token?: Address; dayId?: number } = {},
): Log {
  const topics = encodeEventTopics({
    abi: [DAY_LISTED],
    eventName: "DayListed",
    args: { token: o.token ?? addr(0x70), dayId: o.dayId ?? 20_000 },
  }) as Hex[];
  // DayListed(token, dayId, int64 refPrice8, uint80 refRoundId, uint256 multiplier, address[] markets)
  const data = encodeAbiParameters(
    [{ type: "int64" }, { type: "uint80" }, { type: "uint256" }, { type: "address[]" }],
    [100_00000000n, 0n, 10n ** 18n, markets],
  );
  return baseLog(o.factory ?? FACTORY, block, topics, data);
}

export function tradeLog(market: Address, block: bigint, owner: Address, outcome = 0): Log {
  const topics = encodeEventTopics({
    abi: [TRADE],
    eventName: "Trade",
    args: { owner, outcome, builder: addr(0) },
  }) as Hex[];
  const data = encodeAbiParameters(
    [
      { type: "bool" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "uint256[]" },
    ],
    [true, 10n ** 6n, 5n * 10n ** 5n, 10_000n, [5n * 10n ** 17n, 5n * 10n ** 17n]],
  );
  return baseLog(market, block, topics, data);
}

/** The -32005 "too many results" refusal the pager halves on. */
export const limitError = () =>
  new RpcRequestError({
    body: { method: "eth_getLogs" },
    error: { code: -32005, message: "query returned more than 10000 results" },
    url: SECRET_RPC,
  });
/** A transport failure (not a paging error): the chain is unavailable. */
export const downError = () =>
  new HttpRequestError({ url: SECRET_RPC, status: 502, details: "bad gateway rpc-secret-key" });

export type ReadAnswer =
  | unknown
  | ((args: readonly unknown[], block: bigint | undefined) => unknown);
const key = (a: Address, fn: string) => `${a.toLowerCase()}.${fn}`;

export class FakeChain implements ChainPort {
  head: Head = { number: 1_000n, timestamp: 1_800_000_000 };
  /** Added to the head number after each getBlock, to prove reads are pinned to one block. */
  advance = 0n;
  id = 8_453;
  logs: Log[] = [];
  /** A getLogs range wider than this is refused with -32005. */
  maxSpan: bigint | null = null;
  /** Every call throws this when set. */
  fail: (() => Error) | null = null;
  gas: bigint | (() => Error) = 100_000n;
  /** Each read waits this long, so concurrent reads overlap and maxInFlight can be measured. */
  readDelayMs = 0;
  inFlight = 0;
  maxInFlight = 0;
  /** getLogs never answers (a hung RPC). */
  hangLogs = false;
  /** While set, getLogs waits for it (holdLogs()). */
  private logGate: Promise<void> | null = null;
  readonly reads = new Map<string, ReadAnswer>();
  readonly readCalls: ReadCall[] = [];
  readonly logCalls: ChainLogQuery[] = [];
  readonly okLogCalls: ChainLogQuery[] = [];
  blockCalls = 0;

  /** Addresses without a contract. */
  readonly empty = new Set<Address>();
  codeCalls = 0;
  async code(address: Address): Promise<Hex | undefined> {
    this.check();
    this.codeCalls += 1;
    return this.empty.has(address) ? undefined : "0x60";
  }

  /** The factory's discovery reads (discoverAll). */
  withContracts(): this {
    const c = CONTRACTS;
    for (const [fn, v] of Object.entries({
      calendar: c.calendar,
      allowList: c.allowList,
      pool: c.pool,
      oracle: c.oracle,
      router: c.router,
      staking: c.staking,
    }))
      this.on(c.factory, fn, v);
    this.on(c.pool, "USDG", c.usdg);
    this.on(c.staking, "token", c.clsr);
    return this;
  }

  on(address: Address, functionName: string, answer: ReadAnswer): this {
    this.reads.set(key(address, functionName), answer);
    return this;
  }

  private check() {
    if (this.fail) throw this.fail();
  }

  async getBlock(): Promise<Head> {
    this.check();
    this.blockCalls += 1;
    const h = { ...this.head };
    this.head = { number: this.head.number + this.advance, timestamp: this.head.timestamp };
    return h;
  }

  async chainId(): Promise<number> {
    this.check();
    return this.id;
  }

  async read<T>(call: ReadCall): Promise<T> {
    this.readCalls.push(call);
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.readDelayMs) await Bun.sleep(this.readDelayMs);
      return this.answer<T>(call);
    } finally {
      this.inFlight -= 1;
    }
  }

  private answer<T>(call: ReadCall): T {
    this.check();
    const k = key(call.address, call.functionName);
    if (!this.reads.has(k)) throw new Error(`fake chain: no answer for ${k}`);
    const a = this.reads.get(k);
    return (typeof a === "function" ? a(call.args ?? [], call.blockNumber) : a) as T;
  }

  /** getLogs waits until the returned function is called: a scan that does not finish until the test says so. */
  holdLogs(): () => void {
    let open = () => {};
    this.logGate = new Promise<void>((r) => {
      open = r;
    });
    return () => {
      this.logGate = null;
      open();
    };
  }

  async getLogs(q: ChainLogQuery): Promise<Log[]> {
    this.logCalls.push(q);
    if (this.hangLogs) return new Promise<Log[]>(() => {});
    if (this.logGate) await this.logGate;
    this.check();
    if (this.maxSpan !== null && q.toBlock - q.fromBlock + 1n > this.maxSpan) throw limitError();
    this.okLogCalls.push(q);
    const sel = new Set(q.events.map((e) => toEventSelector(e)));
    const addrs = q.address?.map((a) => a.toLowerCase());
    return this.logs.filter(
      (l) =>
        (l.blockNumber as bigint) >= q.fromBlock &&
        (l.blockNumber as bigint) <= q.toBlock &&
        sel.has(l.topics[0] as Hex) &&
        (!addrs || addrs.includes(l.address.toLowerCase())) &&
        (!q.topic1 || l.topics[1]?.toLowerCase() === q.topic1.toLowerCase()),
    );
  }

  async estimateGas(_tx: { from: Address; to: Address; data: Hex }): Promise<bigint> {
    this.check();
    if (typeof this.gas === "function") throw this.gas();
    return this.gas;
  }
}

/** Ranges are contiguous and cover [from, to] exactly once. */
export function covers(calls: Pick<LogQuery, "fromBlock" | "toBlock">[], from: bigint, to: bigint) {
  let next = from;
  for (const c of [...calls].sort((a, b) => (a.fromBlock < b.fromBlock ? -1 : 1))) {
    if (c.fromBlock !== next) return false;
    next = c.toBlock + 1n;
  }
  return next === to + 1n;
}
