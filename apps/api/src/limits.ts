import { rateIdOf } from "./client.ts";
import type { ApiDeps } from "./deps.ts";
import { ApiError } from "./errors.ts";
import type { KeyRow, KeyService } from "./keys.ts";
import { Lru } from "./lru.ts";
import type { Cls, Guard } from "./procs/registry.ts";

/** Per minute; index 0 = per IP without a key, 1–4 = API key at staking tier 0–3 (spec §8.6). An open trading page costs
 *  about 46 reads a minute, and an office or a mobile network puts many people behind one address: 600 are 13 pages. A
 *  key never gives less than no key. */
export const LIMITS = {
  read: [600, 900, 1_200, 1_800, 2_400],
  build: [60, 90, 120, 240, 480],
  relay: [20, 20, 20, 30, 30],
} as const;
export type Bucket = keyof typeof LIMITS;
/** Idle buckets are dropped after 10 minutes (a full bucket refills in at most one). */
const IDLE_MS = 600_000;
export const MAX_BUCKETS = 100_000;

export function bucketOf(cls: Cls): { bucket: Bucket; cost: number } {
  if (cls === "quote") return { bucket: "read", cost: 2 };
  if (cls === "read") return { bucket: "read", cost: 1 };
  if (cls === "relay") return { bucket: "relay", cost: 1 };
  return { bucket: "build", cost: 1 };
}

export class TokenBucket {
  tokens: number;
  at: number;
  constructor(
    public perMinute: number,
    nowMs: number,
  ) {
    this.tokens = perMinute;
    this.at = nowMs;
  }
  private refill(nowMs: number): void {
    const rate = this.perMinute / 60_000;
    this.tokens = Math.min(this.perMinute, this.tokens + Math.max(0, nowMs - this.at) * rate);
    this.at = Math.max(this.at, nowMs);
  }
  /** A new capacity (a key relinked to another tier) applies from now; tokens above it are dropped. */
  resize(perMinute: number, nowMs: number): void {
    this.refill(nowMs);
    this.perMinute = perMinute;
    this.tokens = Math.min(this.tokens, perMinute);
  }
  take(cost: number, nowMs: number): { ok: boolean; retryAfter: number } {
    this.refill(nowMs);
    if (this.tokens >= cost) {
      this.tokens -= cost;
      return { ok: true, retryAfter: 0 };
    }
    const rate = this.perMinute / 60_000;
    return { ok: false, retryAfter: Math.max(1, Math.ceil((cost - this.tokens) / rate / 1_000)) };
  }
}

/**
 * In-process buckets (D5: one API instance; a shared store is M8), one per (caller, bucket class). At most
 * `max` buckets: least recently used first out, and idle ones are dropped from the front as new ones arrive.
 */
export class RateLimiter {
  private readonly buckets: Lru<string, TokenBucket>;
  /** The clock is injectable so tests can hold time still. */
  constructor(
    private readonly clock: () => number = Date.now,
    max = MAX_BUCKETS,
  ) {
    this.buckets = new Lru(max);
  }
  take(
    id: string,
    bucket: string,
    perMinute: number,
    cost: number,
    nowMs = this.clock(),
  ): { ok: boolean; retryAfter: number } {
    const k = `${id}|${bucket}`;
    let b = this.buckets.get(k);
    if (!b) {
      for (let o = this.buckets.oldest(); o && nowMs - o[1].at > IDLE_MS; o = this.buckets.oldest())
        this.buckets.delete(o[0]);
      b = new TokenBucket(perMinute, nowMs);
      this.buckets.set(k, b);
    } else if (b.perMinute !== perMinute) b.resize(perMinute, nowMs);
    return b.take(cost, nowMs);
  }
  get size(): number {
    return this.buckets.size;
  }
}

/**
 * The rate limit, run before the input is parsed (so invalid input is charged too) and once per procedure call, so a
 * tRPC batch of N costs N times the procedure's cost.
 *  - No key: the caller's IP bucket (IPv6 by /64).
 *  - A key: the key's bucket at its tier (spec adjustment 21), and with it a bucket of the same size that all keys of
 *    that tier share on one IP: anybody can make keys, and more of them give one connection no more. A key is read from the database at most once per
 *    request (a batch shares the read) and at most every 30 s. A key never seen before is read only after the IP
 *    bucket has paid for the read; a malformed, unknown or deleted key spends the IP bucket on every call and is
 *    refused (an unknown hash is remembered for a minute).
 */
export function rateGuard(deps: ApiDeps, limiter: RateLimiter): Guard {
  const memo = new WeakMap<object, Promise<KeyRow>>();
  const spend = (id: string, bucket: Bucket, perMinute: number, cost: number) => {
    const r = limiter.take(id, bucket, perMinute, cost);
    if (!r.ok) throw new ApiError("RATE_LIMITED", { bucket }, r.retryAfter);
  };
  const invalid = (e: unknown) => e instanceof ApiError && e.code === "API_KEY_INVALID";
  return async (ctx, def) => {
    const keys = deps.services.keys as KeyService;
    const { bucket, cost } = bucketOf(def.cls);
    const ipSpend = () => spend(`ip:${rateIdOf(ctx.client.ip)}`, bucket, LIMITS[bucket][0], cost);
    const apiKey = ctx.client.apiKey;
    if (apiKey === null) return ipSpend();
    let p = memo.get(ctx.client);
    let paid = false;
    if (!p) {
      const hit = keys.peek(apiKey);
      if (hit === "invalid") {
        ipSpend();
        throw new ApiError("API_KEY_INVALID");
      }
      if (hit === "stale") p = keys.lookup(apiKey);
      else if (hit) p = Promise.resolve(hit);
      else {
        ipSpend();
        paid = true;
        p = keys.lookup(apiKey);
      }
      memo.set(ctx.client, p);
    }
    let row: KeyRow;
    try {
      row = await p;
    } catch (e) {
      if (!paid && invalid(e)) ipSpend();
      throw e;
    }
    const who = await keys.withTier(row);
    const tier = Math.min(1 + who.tier, 4);
    const limit = LIMITS[bucket][tier] as number;
    spend(`ip:${rateIdOf(ctx.client.ip)}:tier${tier}`, bucket, limit, cost);
    spend(`key:${who.hash}`, bucket, limit, cost);
  };
}
