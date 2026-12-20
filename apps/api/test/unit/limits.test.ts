import { describe, expect, test } from "bun:test";
import type { ApiDeps } from "../../src/deps.ts";
import { ApiError, retryAfterOf } from "../../src/errors.ts";
import { bucketOf, LIMITS, RateLimiter, rateGuard } from "../../src/limits.ts";
import type { AnyProc, Ctx } from "../../src/procs/registry.ts";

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
    const keys = {
      resolve: async (k: string | null) =>
        k === null ? null : { hash: `0x${"ab".repeat(32)}`, tier: tier.value, account: null },
    };
    const deps = { services: { keys } } as unknown as ApiDeps;
    const guard = rateGuard(deps, new RateLimiter(() => 0));
    const ctx = (apiKey: string | null) =>
      ({ deps, client: { ip: "203.0.113.9", apiKey } }) as unknown as Ctx;
    const read = { cls: "read" } as AnyProc;
    for (let i = 0; i < LIMITS.read[3]; i++) await guard(ctx("cls_k"), read, {});
    await expect(guard(ctx("cls_k"), read, {})).rejects.toMatchObject({ code: "RATE_LIMITED" });
    for (let i = 0; i < LIMITS.read[0]; i++) await guard(ctx(null), read, {});
    await expect(guard(ctx(null), read, {})).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });
  test("Retry-After: every 429 has one; a daily cap waits until the next UTC midnight", () => {
    const day = 86_400 * 20_000;
    expect(retryAfterOf(new ApiError("RELAY_ACCOUNT_CAP"), day + 3_600)).toBe(82_800);
    expect(retryAfterOf(new ApiError("RELAY_GLOBAL_CAP"), day)).toBe(86_400);
    expect(retryAfterOf(new ApiError("RATE_LIMITED", {}, 7), day)).toBe(7);
    expect(retryAfterOf(new ApiError("NOT_FOUND"), day)).toBeUndefined();
  });
  test("the tier table", () => {
    expect(LIMITS.read).toEqual([120, 300, 600, 1_200, 2_400]);
    expect(LIMITS.build).toEqual([20, 60, 120, 240, 480]);
    expect(LIMITS.relay).toEqual([5, 10, 10, 20, 20]);
  });
});
