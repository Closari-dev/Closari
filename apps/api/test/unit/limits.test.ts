import { describe, expect, test } from "bun:test";
import type { ApiDeps } from "../../src/deps.ts";
import { ApiError, retryAfterOf } from "../../src/errors.ts";
import { bucketOf, LIMITS, RateLimiter, rateGuard } from "../../src/limits.ts";
import type { AnyProc, Ctx } from "../../src/procs/registry.ts";
import { STREAM_LIMITS } from "../../src/stream.ts";

describe("token buckets (spec §8.6)", () => {
  test("capacity per minute, refilled per second, Retry-After in seconds", () => {
    const l = new RateLimiter();
    for (let i = 0; i < 120; i++) expect(l.take("ip:a", "read", 120, 1, 0).ok).toBe(true);
    const r = l.take("ip:a", "read", 120, 1, 0);
    expect(r).toEqual({ ok: false, retryAfter: 1 });
    expect(l.take("ip:a", "read", 120, 1, 500).ok).toBe(true); // 0.5 s refills one token at 2 a second
    expect(l.take("ip:b", "read", 120, 1, 0).ok).toBe(true); // buckets are per caller
  });
  test("a quote costs 2; classes map to buckets", () => {
    expect(bucketOf("quote")).toEqual({ bucket: "read", cost: 2 });
    expect(bucketOf("key")).toEqual({ bucket: "build", cost: 1 });
    expect(bucketOf("relay")).toEqual({ bucket: "relay", cost: 1 });
    const l = new RateLimiter();
    for (let i = 0; i < 10; i++) expect(l.take("k", "read", 20, 2, 0).ok).toBe(true);
    expect(l.take("k", "read", 20, 2, 0).ok).toBe(false);
  });
  test("the guard: a key spends its own bucket at its tier; no key spends the IP bucket", async () => {
    const tier = { value: 2 };
    const row = { hash: `0x${"ab".repeat(32)}`, account: null, expiresAt: null };
    const keys = {
      peek: () => row,
      lookup: async () => row,
      withTier: async () => ({ ...row, tier: tier.value }),
    };
    const deps = { services: { keys } } as unknown as ApiDeps;
    const guard = rateGuard(deps, new RateLimiter(() => 0));
    const ctx = (apiKey: string | null, ip = "203.0.113.9") =>
      ({ deps, client: { ip, apiKey } }) as unknown as Ctx;
    const read = { cls: "read" } as AnyProc;
    for (let i = 0; i < LIMITS.read[3]; i++) await guard(ctx("cls_k"), read);
    await expect(guard(ctx("cls_k"), read)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    // A relink to a higher tier adopts the new capacity; it does not get a fresh, full bucket.
    tier.value = 3;
    await expect(guard(ctx("cls_k"), read)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    for (let i = 0; i < LIMITS.read[0]; i++) await guard(ctx(null), read);
    await expect(guard(ctx(null), read)).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });
  // Each new key brought a bucket of its own, and a connection may make five a day.
  test("one connection's keys of a tier share that tier's limit, however many they are", async () => {
    const now = 0;
    const row = (apiKey: string) => ({ hash: apiKey, account: null, expiresAt: null });
    const keys = {
      peek: row,
      withTier: async (r: { hash: string }) => ({
        ...r,
        tier: r.hash.startsWith("staked") ? 4 : 0,
      }),
    };
    const deps = { services: { keys } } as unknown as ApiDeps;
    const guard = rateGuard(deps, new RateLimiter(() => now));
    const spend = async (cls: string, apiKey: string | null, ip: string) => {
      const ctx = { deps, client: { ip, apiKey } } as unknown as Ctx;
      for (let n = 0; ; n++)
        try {
          await guard(ctx, { cls } as AnyProc);
        } catch (e) {
          expect(e).toMatchObject({ code: "RATE_LIMITED" });
          return n;
        }
    };
    const me = "2001:db8:1:2::1";
    for (const [cls, limits] of [
      ["build", LIMITS.build],
      ["relay", LIMITS.relay],
      ["read", LIMITS.read],
    ] as const) {
      let all = 0;
      for (let i = 0; i < 150; i++)
        all += await spend(cls, `free-${cls}-${i}`, `2001:db8:1:2::${(i + 1).toString(16)}`);
      expect(all).toBe(limits[1]);
      expect(await spend(cls, null, me)).toBe(limits[0]);
      // A staker behind the same address keeps their own limit, and somebody else is not touched.
      expect(await spend(cls, `staked-${cls}`, me)).toBe(limits[4]);
      expect(await spend(cls, `other-${cls}`, "2001:db8:1:3::1")).toBe(limits[1]);
      // A key gets no more by moving to another address.
      expect(await spend(cls, `other-${cls}`, "2001:db8:1:4::1")).toBe(0);
    }
  });
  test("IPv6 clients are counted by /64: rotating the low 64 bits shares one bucket", async () => {
    const deps = { services: { keys: {} } } as unknown as ApiDeps;
    const guard = rateGuard(deps, new RateLimiter(() => 0));
    const build = { cls: "build" } as AnyProc;
    const ctx = (ip: string) => ({ deps, client: { ip, apiKey: null } }) as unknown as Ctx;
    for (let i = 0; i < LIMITS.build[0]; i++)
      await guard(ctx(`2001:db8:1:2::${(i + 1).toString(16)}`), build);
    await expect(guard(ctx("2001:db8:1:2:ffff:ffff:ffff:ffff"), build)).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
    await guard(ctx("2001:db8:1:3::1"), build); // the next /64 is someone else
  });
  test("the bucket map stays at its cap under churn, least recently used out first", () => {
    const l = new RateLimiter(() => 0, 100);
    for (let i = 0; i < 1_000; i++) l.take(`ip:${i}`, "read", 120, 1);
    expect(l.size).toBe(100);
    // An active caller is not the one evicted: ip:999 was used last, and survives more churn of 99.
    for (let i = 0; i < 119; i++) l.take("ip:999", "read", 120, 1);
    for (let i = 1_000; i < 1_099; i++) l.take(`ip:${i}`, "read", 120, 1);
    expect(l.size).toBe(100);
    expect(l.take("ip:999", "read", 120, 1).ok).toBe(false);
  });
  test("idle buckets are dropped as new callers arrive", () => {
    let now = 0;
    const l = new RateLimiter(() => now, 1_000);
    for (let i = 0; i < 50; i++) l.take(`ip:${i}`, "read", 120, 1);
    now = 700_000;
    l.take("ip:new", "read", 120, 1);
    expect(l.size).toBe(1);
  });
  test("Retry-After: every 429 has one; a daily cap waits until the next UTC midnight", () => {
    const day = 86_400 * 20_000;
    expect(retryAfterOf(new ApiError("RELAY_ACCOUNT_CAP"), day + 3_600)).toBe(82_800);
    expect(retryAfterOf(new ApiError("RELAY_GLOBAL_CAP"), day)).toBe(86_400);
    expect(retryAfterOf(new ApiError("RATE_LIMITED", {}, 7), day)).toBe(7);
    expect(retryAfterOf(new ApiError("NOT_FOUND"), day)).toBeUndefined();
  });
  test("the tier table", () => {
    expect(LIMITS.read).toEqual([600, 900, 1_200, 1_800, 2_400]);
    expect(LIMITS.build).toEqual([60, 90, 120, 240, 480]);
    expect(LIMITS.relay).toEqual([20, 20, 20, 30, 30]);
    // A key never gives less than no key, nor a higher tier less than a lower one.
    for (const l of Object.values(LIMITS)) expect([...l]).toEqual([...l].sort((x, y) => x - y));
    expect(STREAM_LIMITS.perKey).toBeGreaterThanOrEqual(STREAM_LIMITS.perIp);
  });
});
