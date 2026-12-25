// Every visitor's reads of the chain in as few requests as possible, and never more than a fixed number a second: the
// API reads through a public RPC that refuses whoever asks too much, and then it refuses everybody.
import { hasCode } from "@closari/service";
import { type Address, BaseError, HttpRequestError, type PublicClient } from "viem";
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
/** RPC_MAX_PER_SECOND's default. Half of it is for these shared reads, half for building trades. */
export const RPC_MAX_PER_SECOND = 20;
/** The RPC said that it was too much: nothing for this long. */
const REFUSED_MS = 1_000;
const RECOVER_MS = 15_000;
/** Two a second carry a head and 60 reads each second. */
const MIN_PER_SECOND = 2;
const refused = (e: unknown) =>
  e instanceof BaseError &&
  e.walk((x) => x instanceof HttpRequestError && x.status === 429) !== null;

/** At most `max` requests a second, evenly. A request waits for its turn, up to `maxWaitMs`. What an RPC takes is often
 *  not published, so a refusal halves the pace, and each quiet stretch gives one request a second back. */
export class Pace {
  private next = 0;
  private rate: number;
  private changedAt = Number.NEGATIVE_INFINITY;
  constructor(
    private readonly max: number,
    private readonly maxWaitMs = 3_000,
    private readonly clock: () => number = Date.now,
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
    private readonly clock: () => number = Date.now,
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

  /** Whether a contract stands at `address` at `block`. Code that was seen once stays; that there is none is asked again at
   *  every block, so nothing has to be restarted when it comes. A failed read throws, and the next one asks again. */
  hasCode(address: Address, block: bigint): Promise<boolean> {
    if (this.coded.has(address)) return Promise.resolve(true);
    const key = `${address}|${block}`;
    if (this.uncoded?.key === key) return this.uncoded.v;
    const v = this.pace.turn().then(async () => {
      const there = await hasCode(this.client, address, block);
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

const all = new WeakMap<object, SharedReads>();
/** The shared reads of this client. */
export function readsOf(client: PublicClient): SharedReads {
  let r = all.get(client);
  if (!r) {
    r = new SharedReads(client);
    all.set(client, r);
  }
  return r;
}
/** At the start, with the setting's number of requests a second. `through` sends them: a client that never tries again
 *  by itself. */
export function shareReads(
  client: PublicClient,
  perSecond: number,
  through: PublicClient = client,
): SharedReads {
  const r = new SharedReads(through, new Pace(perSecond / 2));
  all.set(client, r);
  builds.set(client, new Pace(perSecond / 2));
  return r;
}

const builds = new WeakMap<object, Pace>();
/** Building a trade simulates it for its owner, which cannot be shared. Those requests have a pace of their own, so that
 *  quotes and builds never hold up each other. */
export function buildTurn(client: PublicClient): Promise<void> {
  let p = builds.get(client);
  if (!p) {
    p = new Pace(RPC_MAX_PER_SECOND / 2);
    builds.set(client, p);
  }
  return p.turn();
}
