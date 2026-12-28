import { calendar, chain, stockViewAbi, stockViewsAbi } from "@closari/core";
import { LIVE_CHAIN_ID, MULTIPLIER_EVENT, ORACLE_REGISTRY } from "@closari/service";
import {
  type Abi,
  type AbiEvent,
  type AbiFunction,
  type AbiParameter,
  type Address,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  getAbiItem,
  type Hex,
  keccak256,
  numberToHex,
  parseTransaction,
  toHex,
  zeroAddress,
} from "viem";
import {
  aggregatorAbi,
  ERROR_ABI,
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
} from "../../src/abis.ts";
import { addr, CLOSE, D, ROUND, T1 } from "./fixtures.ts";

const FEED = addr(0xfeed);
const HUB = addr(0xf6);
export const FACTORY = addr(0xf0);
const C = {
  calendar: addr(0xf1),
  allowList: addr(0xf2),
  pool: addr(0xf3),
  oracle: addr(0xf4),
  router: addr(0xf5),
};
const ABIS: Record<string, Abi> = {
  [FACTORY]: marketFactoryAbi,
  [C.calendar]: exchangeCalendarAbi,
  [C.allowList]: stockTokenAllowListAbi,
  [C.pool]: housePoolAbi,
  [C.oracle]: settlementOracleAbi,
  [C.router]: feeRouterAbi,
  [FEED]: aggregatorAbi,
  [HUB]: stockViewsAbi,
};
const TOKEN_ABI: Abi = stockViewAbi;
/** The block at closeTs − GENESIS is number 0; one block a second. */
const GENESIS = CLOSE - 10_000;
const HASH = `0x${"22".repeat(32)}`;
/** The gas of one request in processQueue. */
export const QUEUE_ITEM_GAS = 80_000;

/** A value of the parameter's type: `v` where it is given, zeros elsewhere. */
function fill(p: AbiParameter, v: unknown): unknown {
  if (p.type === "tuple") {
    const given = (v ?? {}) as Record<string, unknown>;
    const parts = (p as { components: readonly AbiParameter[] }).components;
    return Object.fromEntries(parts.map((c) => [c.name, fill(c, given[c.name ?? ""])]));
  }
  if (v !== undefined) return v;
  if (p.type.endsWith("]")) return [];
  if (p.type === "bool") return false;
  return p.type === "address" ? zeroAddress : 0n;
}
const encode = (params: readonly AbiParameter[], values: readonly unknown[]): Hex =>
  encodeAbiParameters(
    params,
    params.map((p, i) => fill(p, values[i])),
  );

export type RpcError = { code: number; message: string; data?: Hex };
type Request = { id: number; method: string; params: unknown[] };
type Log = { block: bigint; address: Address; topics: Hex[]; data: Hex };
type Day = {
  token: Address;
  dayId: number;
  market: Address;
  close: { final_: boolean; roundId: bigint; price8: bigint; dayVoid: number };
  state: number;
  live: boolean;
  traded: boolean;
  claimable: Map<string, bigint>;
};
export type StubTx = { hash: Hex; nonce: number; call: string; maxFee: bigint; tip: bigint };
type Queued = StubTx & { to: Address | null; args: readonly unknown[] };

const marketOf = (token: Address, dayId: number) =>
  addr(0x10_0000 + Number(BigInt(token) & 0xffn) * 0x1_0000 + dayId);
const rejected = (message: string): RpcError => ({ code: -32000, message });

/** A chain for the real keeper: JSON-RPC on a free local port, so the real clients, discovery, snapshot, planner,
 *  executor and monitor run against it. Its tokens (one, unless a test names more) have day D with one market each; the
 *  oracle, the markets and the pool change state when the keeper's transactions are mined. A test sets the block time
 *  (`now`, seconds after the bell), the error a method answers with (`fail`), and whether transactions are mined. */
export class StubChain {
  now = 0;
  chainId = 31337;
  fail: Record<string, RpcError | undefined> = {};
  /** The RPCs that answer nothing but HTTP 503. */
  readonly down = new Set<"primary" | "secondary">();
  /** Every transaction the node accepted, and every one it refused with `fail`, by its time and function. */
  sent: { at: number; call: string }[] = [];
  refused: { at: number; call: string }[] = [];
  mined: StubTx[] = [];
  /** Accepted and not mined. At most one per nonce. */
  mempool: StubTx[] = [];
  /** Off: transactions stay in the mempool until mine(). */
  automine = true;
  baseFee = 1n;
  /** The keeper's wallet, and what each processQueue takes out of it. */
  balance = 10n ** 18n;
  costOfBatch = 0n;
  /** A processQueue takes its whole gas limit at the most it offers out of the wallet: the worst case. */
  batchTakesItsLimit = false;
  /** What a trade leaves its trader to claim: 5 USDC. */
  claim = 5_000_000n;
  /** What each claimMany takes out of the wallet. */
  costOfClaims = 0n;
  /** So many more balance reads are answered, and the ones after them fail. */
  failBalanceAfter = Number.POSITIVE_INFINITY;
  /** Refuses a transaction behind a missing nonce, as an Orbit node does. */
  refusesGaps = false;
  /** When the feed wrote its only round: 60 s before the bell of day D. */
  round = CLOSE - 60;
  /** So many sends are taken, but answered with HTTP 504. */
  loseAnswers = 0;
  /** Withdrawal requests that were made and that were processed. */
  queue = { tail: 0, head: 0 };
  /** The contract error a function reverts with, whatever its arguments. */
  refuse: Record<string, string | undefined> = {};
  /** Traded markets that the pool counts and no day has. */
  ghosts = 0;
  skipped = false;
  /** What every stock token says of its multiplier. */
  multiplier = { now: 10n ** 18n, next: 10n ** 18n, effectiveAt: 0n };
  /** Address of the factory (lower case) → the stock token behind it. None: the address is the token itself, as on a local
   *  chain. */
  readonly views = new Map<string, Address>();
  /** A node that does not show a transaction before it is mined, as on Base. */
  hidesPending = false;
  /** The gas of one account in claimMany. */
  claimGas = 0n;
  /** The stock tokens answer nothing. */
  tokensFail = false;
  /** How often each view was called. */
  readonly reads: Record<string, number> = {};
  /** A market whose claimable() fails. */
  unreadableClaims: Address | null = null;
  /** The number of requests in flight at once, at most. */
  peak = 0;
  /** The block of every eth_call. */
  readonly blocksRead = new Set<string>();
  /** How long eth_call takes. */
  readMs = 0;

  private listed = true;
  private nonce = 0;
  private inFlight = 0;
  private readonly days = new Map<string, Day>();
  private readonly logs: Log[] = [];
  private readonly receipts = new Map<Hex, { status: Hex; gasUsed: Hex; logs: unknown[] }>();
  private readonly servers = (["primary", "secondary"] as const).map((name) =>
    Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const body = (await req.json()) as Request | Request[];
        if (this.down.has(name)) return new Response("down", { status: 503 });
        const all = Array.isArray(body) ? body : [body];
        const reads = all.filter((r) => r.method === "eth_call");
        this.inFlight += reads.length;
        this.peak = Math.max(this.peak, this.inFlight);
        if (reads.length && this.readMs) await Bun.sleep(this.readMs);
        this.inFlight -= reads.length;
        const replies = [this.answer(all)].flat();
        if (this.loseAnswers > 0 && all.some((r) => r.method === "eth_sendRawTransaction")) {
          this.loseAnswers--;
          return new Response("gateway timeout", { status: 504 });
        }
        return Response.json(Array.isArray(body) ? replies : replies[0]);
      },
    }),
  );

  constructor(private readonly tokens: Address[] = [T1]) {
    this.setListed(true, 1n);
    for (const token of tokens) this.openDay(token, D, 2n);
  }

  get url(): string {
    return this.urlOf(0);
  }
  get secondaryUrl(): string {
    return this.urlOf(1);
  }
  private urlOf(i: number): string {
    return `http://127.0.0.1:${this.servers[i]?.port}`;
  }

  stop(): void {
    for (const s of this.servers) s.stop(true);
  }

  /** StockTokenAllowList.setAsset(token, { …, listed }): the flag and its AssetSet event, for every token. */
  setListed(listed: boolean, block = this.block()): void {
    this.listed = listed;
    for (const token of this.tokens)
      this.log(block, C.allowList, stockTokenAllowListAbi, "AssetSet", {
        token,
        asset: { clFeed: FEED, listed },
      });
  }

  day(token = this.tokens[0] as Address, dayId = D): Day {
    const d = this.days.get(`${token.toLowerCase()}:${dayId}`);
    if (!d) throw new Error(`no day ${token}:${dayId}`);
    return d;
  }

  /** A trade: its event, and what the trader can claim once the market is final. */
  trade(owner: Address, d = this.day(), block = this.block()): void {
    this.log(block, d.market, iLMSRMarketAbi, "Trade", { owner });
    d.claimable.set(owner.toLowerCase(), this.claim);
    d.traded = true;
  }

  /** What is behind an address: as a test says, and on the live chain one of the launch's stocks. */
  private stockAt(to: Address): string | undefined {
    const i = this.tokens.findIndex((t) => t.toLowerCase() === to.toLowerCase());
    return (
      this.views.get(to.toLowerCase()) ??
      (this.chainId === LIVE_CHAIN_ID ? chain.LAUNCH_STOCKS[i]?.token : undefined)
    );
  }

  /** The issuer changes the multiplier at once, with nothing scheduled: only the stock token's own event has the time. */
  stepMultiplier(stockToken: Address, to: bigint): void {
    this.log(this.block(), stockToken, [MULTIPLIER_EVENT], "UIMultiplierUpdated", {
      oldMultiplier: this.multiplier.now,
      newMultiplier: to,
      at: BigInt(CLOSE + this.now),
    });
    this.multiplier = { now: to, next: to, effectiveAt: 0n };
  }

  /** A payout that USDC refused: the pool owes `receiver` nothing any more, as after a later claim. */
  deferWithdrawal(receiver: Address): void {
    this.log(this.block(), C.pool, housePoolAbi, "WithdrawDeferred", { receiver });
  }

  /** A transaction of the keeper's account that this keeper did not send. */
  occupyNonce(maxFee: bigint): void {
    const tx = { hash: keccak256(toHex(`foreign ${this.nonce}`)), nonce: this.nonce, maxFee };
    this.mempool.push({ ...tx, tip: 0n, call: "foreign", to: null, args: [] } as Queued);
  }

  /** The chain drops the block of the latest transaction, and the transaction with it. */
  dropLast(): void {
    this.nonce--;
    this.mined.pop();
  }

  /** Mines every transaction whose nonce is next and whose fee covers the base fee. */
  mine(): void {
    for (;;) {
      const tx = this.mempool.find((t) => t.nonce === this.nonce && t.maxFee >= this.baseFee);
      if (!tx) return;
      this.mempool = this.mempool.filter((t) => t !== tx);
      this.nonce++;
      this.mined.push(tx);
      const { to, call, args } = tx as Queued;
      const failed = to ? this.revert(call, args, to) : undefined;
      const logs = failed || !to ? [] : this.apply(call, args, to);
      const items = logs.length || 1;
      if (call === "processQueue" && this.batchTakesItsLimit)
        this.balance -= (BigInt((30_000 + items * QUEUE_ITEM_GAS) * 12) * tx.maxFee) / 10n;
      this.receipts.set(tx.hash, {
        status: failed ? "0x0" : "0x1",
        gasUsed: numberToHex(call === "processQueue" ? items * QUEUE_ITEM_GAS : 0x20000),
        logs: logs.map((l, i) => ({
          ...l,
          block: undefined,
          blockNumber: numberToHex(this.block()),
          logIndex: numberToHex(i),
        })),
      });
    }
  }

  private block(): bigint {
    return BigInt(CLOSE + this.now - GENESIS);
  }

  private openDay(token: Address, dayId: number, block = this.block()): void {
    const market = marketOf(token, dayId);
    this.days.set(`${token.toLowerCase()}:${dayId}`, {
      token,
      dayId,
      market,
      close: { final_: false, roundId: 0n, price8: 0n, dayVoid: 0 },
      state: 0,
      live: true,
      traded: false,
      claimable: new Map(),
    });
    this.log(block, FACTORY, marketFactoryAbi, "DayListed", { token, dayId, markets: [market] });
  }

  private event(
    address: Address,
    abi: Abi,
    eventName: string,
    given: Record<string, unknown>,
  ): Log {
    const { inputs } = getAbiItem({ abi, name: eventName }) as AbiEvent;
    // Without its indexed zeros a log would not decode, and the keeper would take it for another contract's.
    const args = Object.fromEntries(inputs.map((i) => [i.name, fill(i, given[i.name ?? ""])]));
    const data = inputs.filter((i) => !i.indexed);
    return {
      block: this.block(),
      address,
      topics: encodeEventTopics({ abi, eventName, args } as never) as Hex[],
      data: encode(
        data,
        data.map((i) => args[i.name ?? ""]),
      ),
    };
  }

  private log(
    block: bigint,
    address: Address,
    abi: Abi,
    eventName: string,
    args: Record<string, unknown>,
  ): void {
    this.logs.push({ ...this.event(address, abi, eventName, args), block });
  }

  /** The reply to a request or a batch; `at` is another idea of the time than the chain's own. */
  answer(body: Request | Request[], at?: number): unknown {
    const now = this.now;
    if (at !== undefined) this.now = at;
    try {
      return Array.isArray(body) ? body.map((r) => this.reply(r)) : this.reply(body);
    } finally {
      this.now = now;
    }
  }

  private reply({ id, method, params }: Request): unknown {
    let error = this.fail[method];
    let result: unknown;
    if (method === "eth_sendRawTransaction") {
      const raw = params[0] as Hex;
      const tx = parseTransaction(raw);
      const known = tx.to && ABIS[tx.to.toLowerCase()] ? true : this.marketAt(tx.to);
      const { functionName, args = [] } =
        known && tx.data ? this.decode(tx.to as Address, tx.data) : { functionName: "nothing" };
      if (error) this.refused.push({ at: this.now, call: functionName });
      else {
        error = this.accept({
          hash: keccak256(raw),
          nonce: tx.nonce ?? 0,
          call: functionName,
          maxFee: tx.maxFeePerGas ?? 0n,
          tip: tx.maxPriorityFeePerGas ?? 0n,
          to: known ? (tx.to as Address) : null,
          args,
        });
        result = keccak256(raw);
      }
    }
    if (error) return { jsonrpc: "2.0", id, error };
    result ??= this.result(method, params);
    if (result instanceof Refusal) return { jsonrpc: "2.0", id, error: result.error };
    return result === undefined
      ? { jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } }
      : { jsonrpc: "2.0", id, result };
  }

  /** The node's rules for a transaction of the keeper: its nonce, and 10% more in both fees to replace another. */
  private accept(tx: Queued): RpcError | undefined {
    if (tx.nonce < this.nonce) return rejected("nonce too low");
    if (this.refusesGaps && tx.nonce > this.pendingNonce())
      return rejected(`nonce too high: tx: ${tx.nonce} state: ${this.nonce}`);
    const old = this.mempool.find((t) => t.nonce === tx.nonce);
    if (old?.hash === tx.hash) return rejected("already known");
    if (old && (tx.maxFee * 10n < old.maxFee * 11n || tx.tip * 10n < old.tip * 11n))
      return rejected("replacement transaction underpriced");
    this.mempool = [...this.mempool.filter((t) => t !== old), tx];
    this.sent.push({ at: this.now, call: tx.call });
    if (this.automine) this.mine();
  }

  private result(method: string, params: unknown[]): unknown {
    const number = numberToHex(this.block());
    switch (method) {
      case "eth_chainId":
        return numberToHex(this.chainId);
      case "eth_blockNumber":
        return number;
      case "eth_getBlockByNumber": {
        const at = String(params[0]).startsWith("0x") ? BigInt(params[0] as Hex) : this.block();
        return {
          number: numberToHex(at),
          hash: HASH,
          timestamp: numberToHex(BigInt(GENESIS) + at),
          baseFeePerGas: numberToHex(this.baseFee),
          gasLimit: numberToHex(2n ** 50n),
          transactions: [],
        };
      }
      case "eth_getBalance":
        return this.failBalanceAfter-- > 0
          ? numberToHex(this.balance)
          : new Refusal({ code: -32000, message: "no state" });
      case "eth_getTransactionCount":
        return numberToHex(params[1] === "pending" ? this.pendingNonce() : this.nonce);
      case "eth_maxPriorityFeePerGas":
        return "0x0";
      case "eth_estimateGas": {
        const { to, data } = params[0] as { to: Address; data?: Hex };
        if (!data) return "0x5208";
        const { functionName, args = [] } = this.decode(to, data);
        const error = this.revert(functionName, args, to);
        if (error) return new Refusal(error);
        const { head, tail } = this.queue;
        return functionName === "processQueue"
          ? numberToHex(30_000 + Math.min(Number(args[0]), tail - head) * QUEUE_ITEM_GAS)
          : functionName === "claimMany" && this.claimGas > 0n
            ? numberToHex(30_000n + BigInt((args[0] as Address[]).length) * this.claimGas)
            : "0x30000";
      }
      case "eth_getTransactionByHash": {
        const known = [...(this.hidesPending ? [] : this.mempool), ...this.mined].some(
          (t) => t.hash === params[0],
        );
        return known ? { hash: params[0], type: "0x2", blockNumber: null } : null;
      }
      case "eth_getTransactionReceipt":
        return this.receipts.get(params[0] as Hex) ?? null;
      case "eth_getLogs": {
        const f = params[0] as {
          fromBlock: Hex;
          toBlock: Hex;
          address?: Address[];
          topics: Hex[][];
        };
        const from = f.address?.map((a) => a.toLowerCase());
        return this.logs
          .filter((l) => l.block >= BigInt(f.fromBlock) && l.block <= BigInt(f.toBlock))
          .filter((l) => !from || from.includes(l.address.toLowerCase()))
          .filter((l) => f.topics[0]?.includes(l.topics[0] as Hex))
          .map(({ block, ...l }) => ({
            ...l,
            blockNumber: numberToHex(block),
            logIndex: numberToHex(this.logs.findIndex((x) => x.topics === l.topics)),
          }));
      }
      case "eth_call": {
        const { to, data } = params[0] as { to: Address; data: Hex };
        this.blocksRead.add(String(params[1]));
        const { functionName, args = [] } = this.decode(to, data);
        const error = this.revert(functionName, args, to);
        if (error) return new Refusal(error);
        const { outputs } = getAbiItem({ abi: this.abi(to), name: functionName }) as AbiFunction;
        const value = this.read(functionName, args, to);
        return encode(outputs, outputs.length === 1 ? [value] : ((value ?? []) as unknown[]));
      }
    }
  }

  /** Like a real node's: a transaction behind a missing nonce does not count. */
  private pendingNonce(): number {
    let n = this.nonce;
    while (this.mempool.some((t) => t.nonce === n)) n++;
    return n;
  }

  private marketAt(to: Address | null | undefined): Day | undefined {
    return [...this.days.values()].find((d) => d.market.toLowerCase() === to?.toLowerCase());
  }

  private abi(to: Address): Abi {
    const abi =
      ABIS[to.toLowerCase()] ??
      (this.marketAt(to) ? iLMSRMarketAbi : undefined) ??
      (this.tokens.some((t) => t.toLowerCase() === to.toLowerCase()) ? TOKEN_ABI : undefined);
    if (!abi) throw new Error(`no contract at ${to}`);
    return abi;
  }

  private decode(to: Address, data: Hex): { functionName: string; args?: readonly unknown[] } {
    return decodeFunctionData({ abi: this.abi(to), data });
  }

  private dayAt(args: readonly unknown[]): Day | undefined {
    return this.days.get(`${String(args[0]).toLowerCase()}:${Number(args[1])}`);
  }

  /** The contracts' refusals that matter here. */
  private revert(name: string, args: readonly unknown[], to: Address): RpcError | undefined {
    if (name === "latestRoundData" && this.feedRefuses)
      return { code: 3, message: "execution reverted" };
    if (name === "claimable" && to.toLowerCase() === this.unreadableClaims?.toLowerCase())
      return { code: -32603, message: "Internal error" };
    if (this.tokensFail && this.tokens.some((t) => t.toLowerCase() === to.toLowerCase()))
      return { code: -32603, message: "Internal error" };
    if ((name === "token" || name === "registry") && !this.stockAt(to))
      return { code: 3, message: "execution reverted", data: "0x" };
    const errorName =
      this.refuse[name] ??
      (name === "settleClose" && this.dayAt(args)?.close.final_
        ? "AlreadyFinal"
        : name === "sweep" && !this.marketAt(to)?.live
          ? "AlreadySwept"
          : name === "listDay" && this.tradedLive() > 0
            ? "SweepsPending"
            : undefined);
    return errorName
      ? {
          code: 3,
          message: "execution reverted",
          data: revertData(errorName),
        }
      : undefined;
  }

  /** As if this day had not been listed. */
  unlist(token: Address, dayId: number): void {
    this.days.delete(`${token.toLowerCase()}:${dayId}`);
  }

  /** The price feed answers latestRoundData with a revert. */
  feedRefuses = false;

  private tradedLive(): number {
    return this.ghosts + [...this.days.values()].filter((d) => d.live && d.traded).length;
  }

  /** What the contracts answer; anything left out is zero. */
  private read(name: string, args: readonly unknown[], to: Address): unknown {
    this.reads[name] = (this.reads[name] ?? 0) + 1;
    const m = this.marketAt(to);
    switch (name) {
      case "calendar":
      case "allowList":
      case "pool":
      case "oracle":
      case "router":
        return C[name];
      case "session": {
        const s = calendar.sessionFor(calendar.isoOf(Number(args[0])));
        return { openTs: BigInt(s?.openTs ?? 0), closeTs: BigInt(s?.closeTs ?? 0) };
      }
      case "asset":
        return { clFeed: FEED, listed: this.listed };
      case "dayInfo": {
        const d = this.dayAt(args);
        if (!d) return undefined;
        const s = calendar.sessionFor(calendar.isoOf(d.dayId));
        return {
          createdTs: 1n,
          openTs: BigInt(s?.openTs ?? 0),
          closeTs: BigInt(s?.closeTs ?? 0),
          clFeed: FEED,
          markets: [d.market],
        };
      }
      case "closeResult":
        return this.dayAt(args)?.close;
      case "config":
        return { haltTs: this.haltOf(m?.dayId ?? D) };
      case "state":
        return BigInt(m?.state ?? 0);
      case "claimable":
        return m?.claimable.get(String(args[0]).toLowerCase()) ?? 0n;
      case "marketInfo": {
        const about = this.marketAt(args[0] as Address);
        return [0n, 0n, 0n, about?.live ?? false, about?.traded ?? false];
      }
      case "finalInfo":
        return [0n, BigInt(m?.close.dayVoid ?? 0)];
      case "tradedLiveMarkets":
        return BigInt(this.tradedLive());
      case "token":
        return this.stockAt(to);
      case "registry":
        return ORACLE_REGISTRY;
      case "BEACON":
        return HUB;
      case "viewOf":
        return this.tokens.find(
          (t) => this.stockAt(t)?.toLowerCase() === String(args[0]).toLowerCase(),
        );
      case "uiMultiplier":
        return this.multiplier.now;
      case "newUIMultiplier":
        return this.multiplier.next;
      case "effectiveAt":
        return this.multiplier.effectiveAt;
      case "isSkipped":
        return this.skipped;
      case "queueHead":
        return BigInt(this.queue.head);
      case "queueTail":
        return BigInt(this.queue.tail);
      case "maturedQueuePending":
        return this.queue.head < this.queue.tail;
      case "latestRoundData":
      case "getRoundData":
        return [ROUND_1, 18_812_000_000n, BigInt(this.round), BigInt(this.round), ROUND_1];
    }
  }

  private haltOf(dayId: number): bigint {
    return BigInt(calendar.sessionFor(calendar.isoOf(dayId))?.openTs ?? 0);
  }

  /** What a mined transaction changes; its events. A test calls it for a transaction of somebody else, by default on
   *  day D of the only token. */
  apply(
    call: string,
    args: readonly unknown[] = [this.tokens[0], D],
    to: Address = this.day().market,
  ): Log[] {
    const d = this.dayAt(args);
    const m = this.marketAt(to);
    if (call === "settleClose" && d)
      d.close = { final_: true, roundId: ROUND, price8: 18_812_000_000n, dayVoid: 0 };
    if (call === "voidExpired" && d)
      d.close = { final_: true, roundId: 0n, price8: 0n, dayVoid: 6 };
    if (call === "settleMarkets" && d) d.state = d.close.dayVoid ? 2 : 1;
    if (call === "sweep" && m) m.live = false;
    if (call === "claimMany" && m) {
      this.balance -= this.costOfClaims;
      for (const a of args[0] as Address[]) m.claimable.delete(a.toLowerCase());
    }
    if (call === "listDay") this.openDay(args[0] as Address, Number(args[1]));
    if (call !== "processQueue") return [];
    this.balance -= this.costOfBatch;
    const n = Math.min(Number(args[0]), this.queue.tail - this.queue.head);
    return Array.from({ length: n }, () =>
      this.event(C.pool, housePoolAbi, "WithdrawProcessed", { id: BigInt(this.queue.head++) }),
    );
  }
}
/** A contract error with zeros for its arguments. */
function revertData(errorName: string): Hex {
  const { inputs } = ERROR_ABI.find((e) => e.name === errorName) ?? { inputs: [] };
  const args = inputs.map((i) => fill(i, undefined));
  return encodeErrorResult({ abi: ERROR_ABI, errorName, args } as never);
}

class Refusal {
  constructor(readonly error: RpcError) {}
}
const ROUND_1 = (1n << 64n) | 1n;
