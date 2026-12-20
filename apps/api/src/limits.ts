import type { ApiDeps } from "./deps.ts";
import { ApiError } from "./errors.ts";
import type { KeyService } from "./keys.ts";
import type { Cls, Guard } from "./procs/registry.ts";

/** Per minute; index 0 = per IP without a key, 1–4 = API key at staking tier 0–3 (spec §8.6). */
export const LIMITS = {
  read: [120, 300, 600, 1_200, 2_400],
  build: [20, 60, 120, 240, 480],
  relay: [5, 10, 10, 20, 20],
} as const;
export type Bucket = keyof typeof LIMITS;
/** Idle buckets are dropped after 10 minutes (a full bucket refills in at most one). */
const IDLE_MS = 600_000;
const MAX_BUCKETS = 100_000;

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
    readonly perMinute: number,
    nowMs: number,
  ) {
    this.tokens = perMinute;
    this.at = nowMs;
  }
  take(cost: number, nowMs: number): { ok: boolean; retryAfter: number } {
    const rate = this.perMinute / 60_000;
    this.tokens = Math.min(this.perMinute, this.tokens + Math.max(0, nowMs - this.at) * rate);
    this.at = Math.max(this.at, nowMs);
    if (this.tokens >= cost) {
      this.tokens -= cost;
      return { ok: true, retryAfter: 0 };
    }
    return { ok: false, retryAfter: Math.max(1, Math.ceil((cost - this.tokens) / rate / 1_000)) };
  }
}

/** In-process buckets (D5: one API instance; a shared store is M8). */
export class RateLimiter {
  private readonly buckets = new Map<string, TokenBucket>();
  /** The clock is injectable so tests can hold time still. */
  constructor(private readonly clock: () => number = Date.now) {}
  take(
    id: string,
    bucket: Bucket,
    perMinute: number,
    cost: number,
    nowMs = this.clock(),
  ): { ok: boolean; retryAfter: number } {
    const k = `${id}|${bucket}|${perMinute}`;
    let b = this.buckets.get(k);
    if (!b) {
      if (this.buckets.size >= MAX_BUCKETS) this.prune(nowMs);
      b = new TokenBucket(perMinute, nowMs);
      this.buckets.set(k, b);
    }
    return b.take(cost, nowMs);
  }
  prune(nowMs: number): void {
    for (const [k, b] of this.buckets) if (nowMs - b.at > IDLE_MS) this.buckets.delete(k);
  }
  get size(): number {
    return this.buckets.size;
  }
}

/**
 * A valid key spends the key's bucket at its tier; no key spends the caller's IP bucket (spec adjustment 21).
 * Every procedure call passes here, one per item of a tRPC batch, so a batch of N costs N times the procedure's cost.
 * A malformed or unknown key spends the IP bucket before it is refused, so guessing keys is rate limited too.
 */
export function rateGuard(deps: ApiDeps, limiter: RateLimiter): Guard {
  const spend = (id: string, bucket: Bucket, perMinute: number, cost: number) => {
    const r = limiter.take(id, bucket, perMinute, cost);
    if (!r.ok) throw new ApiError("RATE_LIMITED", { bucket }, r.retryAfter);
  };
  return async (ctx, def) => {
    const keys = deps.services.keys as KeyService;
    const { bucket, cost } = bucketOf(def.cls);
    const ipId = `ip:${ctx.client.ip}`;
    let who: Awaited<ReturnType<KeyService["resolve"]>>;
    try {
      who = await keys.resolve(ctx.client.apiKey);
    } catch (e) {
      if (e instanceof ApiError && e.code === "API_KEY_INVALID")
        spend(ipId, bucket, LIMITS[bucket][0], cost);
      throw e;
    }
    if (!who) return spend(ipId, bucket, LIMITS[bucket][0], cost);
    const perMinute = LIMITS[bucket][Math.min(1 + who.tier, 4)] as number;
    spend(`key:${who.hash}`, bucket, perMinute, cost);
  };
}
