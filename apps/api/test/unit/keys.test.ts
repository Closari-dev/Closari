import { describe, expect, test } from "bun:test";
import type { Sql } from "@closari/db";
import { serializeErc6492Signature, serializeErc8010Signature, signatureToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  isWrappedSignature,
  KEYS_PER_IP_DAY,
  KeyService,
  newKey,
  TIER_FALLBACK_MS,
} from "../../src/keys.ts";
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

  test("single flight: concurrent reads of one key hash and of one account's tier share one read", async () => {
    let selects = 0;
    const sql = ((strings: TemplateStringsArray, ...v: unknown[]) => {
      if (!strings[0]?.includes("select k.key_hash")) return Promise.resolve([]);
      selects++;
      return new Promise((r) =>
        setTimeout(() => r([{ key_hash: v[0], account: null, expires_at: null }]), 20),
      );
    }) as unknown as Sql;
    let accountReads = 0;
    const chain = stubChain({
      account: async () => {
        accountReads++;
        await Bun.sleep(20);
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
    const k = new KeyService({ sql, chain, chainId: 31337, now: () => NOW });
    const key = newKey();
    const rows = await Promise.all(Array.from({ length: 25 }, () => k.lookup(key)));
    expect(selects).toBe(1);
    expect(k.lookups).toBe(1);
    expect(new Set(rows.map((r) => r.hash)).size).toBe(1);
    await k.lookup(key); // the flight ended: a later call reads again
    expect(selects).toBe(2);
    const tiers = await Promise.all(Array.from({ length: 25 }, () => k.tierOf(A)));
    expect(new Set(tiers)).toEqual(new Set([2]));
    expect(accountReads).toBe(1);
  });
});

describe("single flight failures", () => {
  test("a rejected read reaches every joiner, and the next call reads again", async () => {
    let selects = 0;
    let fail = true;
    const sql = ((strings: TemplateStringsArray, ...v: unknown[]) => {
      if (!strings[0]?.includes("select k.key_hash")) return Promise.resolve([]);
      selects++;
      return new Promise((res, rej) =>
        setTimeout(
          () =>
            fail
              ? rej(new Error("connection lost"))
              : res([{ key_hash: v[0], account: null, expires_at: null }]),
          20,
        ),
      );
    }) as unknown as Sql;
    const k = new KeyService({ sql, chain: stubChain(), chainId: 31337, now: () => NOW });
    const key = newKey();
    const r = await Promise.allSettled(Array.from({ length: 5 }, () => k.lookup(key)));
    expect(r.every((x) => x.status === "rejected")).toBe(true);
    expect(selects).toBe(1);
    fail = false;
    await k.lookup(key);
    expect(selects).toBe(2);
  });
});

describe("wrapped signature detector", () => {
  const sig = signatureToHex({ r: `0x${"11".repeat(32)}`, s: `0x${"22".repeat(32)}`, yParity: 0 });
  test("a plain signature is not wrapped", () => {
    expect(isWrappedSignature(sig)).toBe(false);
    expect(isWrappedSignature("0x")).toBe(false);
  });
  test("an ERC-6492 wrapper is detected", () => {
    const w = serializeErc6492Signature({ address: A, data: "0x1234", signature: sig });
    expect(isWrappedSignature(w)).toBe(true);
  });
  test("an ERC-8010 wrapper is detected", async () => {
    // anvil's public test key 0
    const acct = privateKeyToAccount(
      "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
    );
    const authorization = await acct.signAuthorization({ address: A, chainId: 31337, nonce: 0 });
    const w = serializeErc8010Signature({ authorization, signature: sig });
    expect(isWrappedSignature(w)).toBe(true);
  });
});
