import { describe, expect, test } from "bun:test";
import type { Sql } from "@closari/db";
import { KEYS_PER_IP_DAY, KeyService, TIER_FALLBACK_MS } from "../../src/keys.ts";
import { stubChain } from "../support.ts";

// A tagged-template stand-in for postgres.js: every statement succeeds with no rows.
const fakeSql = (() => Promise.resolve([])) as unknown as Sql;
const NOW = 1_800_000_000;
const A = "0x00000000000000000000000000000000000000a1" as const;

describe("KeyService without a database", () => {
  test("keys per IP per day count IPv6 by /64", async () => {
    const k = new KeyService({ sql: fakeSql, chain: stubChain(), chainId: 31337, now: () => NOW });
    for (let i = 0; i < KEYS_PER_IP_DAY; i++) await k.create(`2001:db8:5:6::${i + 1}`);
    await expect(k.create("2001:db8:5:6:abcd::1")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    await k.create("2001:db8:5:7::1");
  });

  test("the per-IP-day map stays at its cap under churn", async () => {
    const k = new KeyService({
      sql: fakeSql,
      chain: stubChain(),
      chainId: 31337,
      now: () => NOW,
      maxEntries: 10,
    });
    for (let i = 0; i < 200; i++) await k.create(`10.3.${i >> 8}.${i & 255}`);
    expect(k.createdSize).toBe(10);
  });

  test("a malformed key is refused from memory", () => {
    const k = new KeyService({ sql: fakeSql, chain: stubChain(), chainId: 31337, now: () => NOW });
    expect(k.peek("nope")).toBe("invalid");
    expect(k.peek(`cls_${"a".repeat(43)}`)).toBeNull();
  });

  test("an RPC outage: the last known tier (or 0) is used for 30 s, with one warning per window", async () => {
    let up = true;
    let reads = 0;
    let ms = 0;
    const lines: unknown[][] = [];
    const chain = stubChain({
      account: async () => {
        reads++;
        if (!up) throw new Error("connect ECONNREFUSED");
        return {
          lpBalance: 0n,
          owedWithdrawal: 0n,
          matureOf: 10_000n * 10n ** 18n,
          pendingAmount: 0n,
          pendingSince: 0,
          discountBps: 0,
        };
      },
    });
    const k = new KeyService({
      sql: fakeSql,
      chain,
      chainId: 31337,
      now: () => NOW,
      nowMs: () => ms,
      log: (...l: unknown[]) => void lines.push(l),
    });
    expect(await k.tierOf(A)).toBe(2);
    up = false;
    ms = 600_001; // the 10-minute cache has lapsed
    expect(await k.tierOf(A)).toBe(2); // the last known tier
    const after = reads;
    ms += 1_000;
    expect(await k.tierOf(A)).toBe(2); // cached for the fallback window: no new read
    expect(reads).toBe(after);
    ms += TIER_FALLBACK_MS;
    expect(await k.tierOf(A)).toBe(2);
    expect(reads).toBe(after + 1);
    // An account never read before falls back to 0, within the same warning window.
    expect(await k.tierOf("0x00000000000000000000000000000000000000b2")).toBe(0);
    expect(lines.filter((l) => l[0] === "warn").length).toBe(2);
    for (const l of lines) expect(JSON.stringify(l)).not.toContain("cls_");
  });
});
