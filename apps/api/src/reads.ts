// Every visitor's reads of the chain in as few requests as possible, and never more than a fixed number a second: the
// API reads through a public RPC that refuses whoever asks too much, and then it refuses everybody.
import { isRateLimited as refused, stakingStatus } from "@closari/service";
import {
  type Address,
  BaseError,
  type Chain,
  createPublicClient,
  createTransport,
  type EIP1193RequestFn,
  HttpRequestError,
  type PublicClient,
  TimeoutError,
  type Transport,
} from "viem";
import { ApiError } from "./errors.ts";
import { revertOf } from "./trade/revert.ts";

export type Head = { number: bigint; timestamp: number };
export type ReadCall = {
  address: Address;
  abi: unknown;
  functionName: string;
  args?: readonly unknown[];
};

/** A head is used again this long. */
export const HEAD_MS = 500;
/** When the RPC gives no newer one, the last head goes on for this long: a little old is better than nothing. */
export const STALE_MS = 10_000;
/** After the RPC failed to name its head it is asked again no sooner. */
const HEAD_RETRY_MS = 1_000;
/** Reads in one request. The market's own quote costs about 0.1 million gas; nodes allow a call 50 million. */
export const READS_PER_REQUEST = 60;
/** The answers of this many blocks are kept. */
const BLOCKS_KEPT = 4;
/** So many reads may wait, about two seconds' worth: more is an overload, not a queue. */
export const QUEUE_MAX = 1_200;
/** RPC_MAX_PER_SECOND's default. Half of it is for these shared reads, half for what cannot be shared. */
export const RPC_MAX_PER_SECOND = 20;
/** The RPC said that it was too much: nothing for this long. */
const REFUSED_MS = 1_000;
const RECOVER_MS = 15_000;
/** Milliseconds that only go forward. The time of day can be set back, and then nothing would have its turn for that long. */
const elapsed = () => performance.now();
/** Two a second carry a head and 60 reads each second. */
const MIN_PER_SECOND = 2;

/** At most `max` requests a second, evenly. A request waits for its turn, up to `maxWaitMs`. What an RPC takes is often
 *  not published, so a refusal halves the pace, and each quiet stretch gives one request a second back. */
export class Pace {
  private next = 0;
  private rate: number;
  private changedAt = Number.NEGATIVE_INFINITY;
  constructor(
    private readonly max: number,
    private readonly maxWaitMs = 3_000,
    private readonly clock: () => number = elapsed,
  ) {
    this.rate = max;
  }
  get perSecond(): number {
    return this.rate;
  }
  async turn(): Promise<void> {
    const now = this.clock();
    if (this.rate < this.max && now - this.changedAt >= RECOVER_MS) {
      this.rate = Math.min(this.max, this.rate + 1);
      this.changedAt = now;
    }
    const at = Math.max(now, this.next);
    if (at - now > this.maxWaitMs) throw new ApiError("UPSTREAM_RPC");
    this.next = at + 1_000 / this.rate;
    if (at > now) await Bun.sleep(at - now);
  }
  /** Nothing for a second, then half as fast. The refusals of one burst count once. */
  refused(): void {
    const now = this.clock();
    this.next = Math.max(this.next, now + REFUSED_MS);
    if (now - this.changedAt < REFUSED_MS) return;
    this.rate = Math.max(Math.min(MIN_PER_SECOND, this.max), this.rate / 2);
    this.changedAt = now;
  }
}

type Waiting = {
  call: ReadCall;
  again?: boolean;
  resolve(v: unknown): void;
  reject(e: unknown): void;
};

/** One for each client. What several callers ask at one block is read once, and everything that waits for its turn goes
 *  into one request (viem's multicall without a contract of its own on the chain). */
export class SharedReads {
  private readonly answers = new Map<bigint, Map<string, Promise<unknown>>>();
  private readonly queues = new Map<bigint, Waiting[]>();
  private waiting = 0;
  private pumping = false;
  private asked: { at: number; v: Promise<Head> } | null = null;
  private good: { at: number; v: Head } | null = null;
  private failedAt = Number.NEGATIVE_INFINITY;
  private readonly coded = new Set<Address>();
  /** Only staking is asked for, so one answer is kept. */
  private uncoded: { key: string; v: Promise<boolean> } | null = null;
  /** For the load test: how much was asked of us, and how much we asked. */
  readonly stats = { heads: 0, requests: 0, asked: 0, sent: 0 };

  constructor(
    private readonly client: PublicClient,
    private readonly pace = new Pace(RPC_MAX_PER_SECOND / 2),
    private readonly clock: () => number = elapsed,
  ) {}

  /** The blocks whose answers are kept. */
  get kept(): number {
    return this.answers.size;
  }

  head(): Promise<Head> {
    const now = this.clock();
    if (this.asked && now - this.asked.at <= HEAD_MS) return this.asked.v;
    const last = this.good;
    if (last && now - this.failedAt < HEAD_RETRY_MS && now - last.at < STALE_MS)
      return Promise.resolve(last.v);
    const v = this.newHead().catch((e) => {
      if (refused(e)) this.pace.refused();
      this.asked = null;
      this.failedAt = this.clock();
      if (last && this.clock() - last.at < STALE_MS) return last.v;
      throw e;
    });
    this.asked = { at: now, v };
    return v;
  }

  private async newHead(): Promise<Head> {
    await this.pace.turn();
    this.stats.heads += 1;
    const b = await this.client.getBlock();
    // Behind a load balancer a node can be older than the one before it.
    const v = { number: b.number as bigint, timestamp: Number(b.timestamp) };
    if (!this.good || v.number >= this.good.v.number || this.clock() - this.good.at >= STALE_MS)
      this.good = { at: this.clock(), v };
    return this.good.v;
  }

  /** Whether our staking contract stands at `address` at `block`. One that was seen once stays; that there is none is asked again at
   *  every block, so nothing has to be restarted when it comes. A failed read throws, and the next one asks again. */
  hasStaking(address: Address, block: bigint): Promise<boolean> {
    if (this.coded.has(address)) return Promise.resolve(true);
    const key = `${address}|${block}`;
    if (this.uncoded?.key === key) return this.uncoded.v;
    const v = this.pace.turn().then(async () => {
      const there = (await stakingStatus(this.client, address, block)) === "ours";
      if (there) this.coded.add(address);
      return there;
    });
    const asked = { key, v };
    this.uncoded = asked;
    v.catch((e) => {
      if (refused(e)) this.pace.refused();
      if (this.uncoded === asked) this.uncoded = null;
    });
    return v;
  }

  /** The answer at `block`. A revert is an answer too, and rejects as viem's own error. */
  read<T>(call: ReadCall, block: bigint): Promise<T> {
    this.stats.asked += 1;
    let at = this.answers.get(block);
    if (!at) {
      at = new Map();
      this.answers.set(block, at);
      if (this.answers.size > BLOCKS_KEPT) {
        const [oldest] = [...this.answers.keys()].sort((a, b) => (a < b ? -1 : 1));
        if (oldest !== undefined && oldest !== block) this.answers.delete(oldest);
      }
    }
    const key = `${call.address}|${call.functionName}|${(call.args ?? []).map(String).join("|")}`;
    const known = at.get(key);
    if (known) return known as Promise<T>;
    if (this.waiting >= QUEUE_MAX) return Promise.reject(new ApiError("UPSTREAM_RPC"));
    const answers = at;
    const p = new Promise<unknown>((resolve, reject) => {
      const q = this.queues.get(block) ?? [];
      q.push({ call, resolve, reject });
      this.queues.set(block, q);
      this.waiting += 1;
    });
    answers.set(key, p);
    // Not an answer of the contract: the next one who asks tries again.
    p.catch((e) => {
      if (revertOf(e) === null) answers.delete(key);
    });
    void this.pump();
    return p as Promise<T>;
  }

  /** Takes its turn, then sends what waits by then. The older block goes ahead. */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    await Bun.sleep(0); // the other reads of the same request join
    while (this.queues.size > 0) {
      const failed = await this.pace.turn().then(
        () => null,
        (e: unknown) => e,
      );
      const [block, q] = this.queues.entries().next().value as [bigint, Waiting[]];
      const batch = q.splice(0, READS_PER_REQUEST);
      if (q.length === 0) this.queues.delete(block);
      this.waiting -= batch.length;
      if (failed) for (const w of batch) w.reject(failed);
      else void this.send(batch, block);
    }
    this.pumping = false;
  }

  private async send(batch: Waiting[], blockNumber: bigint): Promise<void> {
    this.stats.requests += 1;
    this.stats.sent += batch.length;
    const { client } = this;
    try {
      // A stand-in in a test may have no multicall.
      if (typeof client.multicall !== "function" || batch.length === 1) {
        await Promise.all(
          batch.map((w) =>
            client.readContract({ ...w.call, blockNumber } as never).then(w.resolve, w.reject),
          ),
        );
        return;
      }
      const results = (await client.multicall({
        contracts: batch.map((w) => w.call),
        allowFailure: true,
        deployless: true,
        batchSize: Number.MAX_SAFE_INTEGER,
        blockNumber,
      } as never)) as { status: string; result?: unknown; error?: unknown }[];
      const lost: Waiting[] = [];
      for (const [i, w] of batch.entries()) {
        const r = results[i];
        if (r?.status === "success") {
          w.resolve(r.result);
          continue;
        }
        const e = r?.error ?? new ApiError("UPSTREAM_RPC");
        // The request failed and not the contract: once more, in its turn. The client itself does not try again, or
        // the number of requests a second would be a wish.
        if (revertOf(e) !== null || w.again) {
          w.reject(e);
          continue;
        }
        if (refused(e)) this.pace.refused();
        lost.push({ ...w, again: true });
      }
      if (lost.length === 0) return;
      this.queues.set(blockNumber, [...lost, ...(this.queues.get(blockNumber) ?? [])]);
      this.waiting += lost.length;
      void this.pump();
    } catch (e) {
      for (const w of batch) w.reject(e);
    }
  }
}

/** Whose request it is: a visitor's, or the API's own (the relayer's transactions, the watch of USDC). */
export type Whose = "visitor" | "own";
type Turn = { at: number; go(): void; refuse(): void };
const NO_TURN_MS = 100;

/** One pace for the requests that cannot be shared. The API's own go ahead of the visitors' and are never turned away, or a relay
 *  could not be sent while many build trades. When both wait they take turns, so that relays never stop the visitors either. */
export class Lane {
  private readonly waiting: Record<Whose, Turn[]> = { visitor: [], own: [] };
  private last: Whose = "visitor";
  private pumping = false;
  constructor(
    readonly pace: Pace,
    private readonly maxWaitMs = 3_000,
    private readonly clock: () => number = elapsed,
  ) {}

  turn(whose: Whose): Promise<void> {
    const q = this.waiting[whose];
    const refusal = () => new TimeoutError({ body: {}, url: "rpc" });
    // More than can have their turn in time: said at once, as Pace does.
    if (whose === "visitor" && q.length >= (this.pace.perSecond * this.maxWaitMs) / 1_000)
      return Promise.reject(refusal());
    const p = new Promise<void>((resolve, reject) => {
      q.push({ at: this.clock(), go: resolve, refuse: () => reject(refusal()) });
    });
    void this.pump();
    return p;
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    const { visitor, own } = this.waiting;
    while (visitor.length > 0 || own.length > 0) {
      // A pace that gives no turn is asked again: whoever waits here has nobody else to call them.
      const isTurn = await this.pace.turn().then(
        () => true,
        () => Bun.sleep(NO_TURN_MS).then(() => false),
      );
      const late = this.clock() - this.maxWaitMs;
      while (visitor[0] && visitor[0].at < late) visitor.shift()?.refuse();
      if (!isTurn) continue;
      const whose =
        own.length > 0 && (visitor.length === 0 || this.last === "visitor") ? own : visitor;
      this.last = whose === own ? "own" : "visitor";
      whose.shift()?.go();
    }
    this.pumping = false;
  }
}

/** A request whose answer did not come is asked again so often, each time in its turn. */
const AGAIN = 2;
const AGAIN_AFTER_MS = 150;

/** `node`, and before each request a turn in the lane. */
export function paced(node: Transport, lane: Lane, whose: Whose): Transport {
  return (params) => {
    const inner = node({ ...params, retryCount: 0 });
    const ask = inner.request as (a: unknown, o?: { signal?: AbortSignal }) => Promise<unknown>;
    return createTransport({
      key: "paced",
      name: "JSON-RPC in turn",
      type: "paced",
      retryCount: 0,
      timeout: inner.config.timeout,
      request: (async (args: unknown, options?: { signal?: AbortSignal }) => {
        for (let tries = 0; ; tries++) {
          await lane.turn(whose);
          try {
            return await ask(args, options);
          } catch (e) {
            const full = refused(e);
            if (full) lane.pace.refused();
            const silent =
              e instanceof BaseError &&
              e.walk((x) => x instanceof HttpRequestError || x instanceof TimeoutError) !== null;
            if (tries >= AGAIN || options?.signal?.aborted || !(full || silent)) throw e;
          }
          await Bun.sleep(AGAIN_AFTER_MS * 2 ** tries);
        }
      }) as EIP1193RequestFn,
    });
  };
}

const all = new WeakMap<object, SharedReads>();
const owns = new WeakMap<object, PublicClient>();

/** The shared reads of this client. */
export function readsOf(client: PublicClient): SharedReads {
  let r = all.get(client);
  if (!r) {
    r = new SharedReads(client);
    all.set(client, r);
  }
  return r;
}

/** The client for the API's own requests, beside the visitors' one. A client that `paceReads` did not make stands for both. */
export const ownClientOf = (client: PublicClient): PublicClient => owns.get(client) ?? client;

/** The API's client for one RPC. No request passes by the setting's number a second: half of it is for the shared reads, and half
 *  for the rest, where the API's own requests go ahead. */
export function paceReads(node: Transport, chain: Chain | undefined, perSecond: number) {
  const lane = new Lane(new Pace(perSecond / 2));
  const of = (whose: Whose) =>
    createPublicClient({
      chain,
      transport: paced(node, lane, whose),
      pollingInterval: 1_000,
    }) as PublicClient;
  const client = of("visitor");
  // The shared reads have their own way of asking again.
  const once = createPublicClient({
    chain,
    transport: (p) => node({ ...p, retryCount: 0 }),
  }) as PublicClient;
  all.set(client, new SharedReads(once, new Pace(perSecond / 2)));
  owns.set(client, of("own"));
  return client;
}
