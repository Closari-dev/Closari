import { describe, expect, test } from "bun:test";
import type { Address } from "viem";
import { Discovery } from "../../src/discovery.ts";
import { Payouts, READS_PER_TICK } from "../../src/payouts.ts";
import { claimKey } from "../../src/planner.ts";
import { addr, CLOSE, D, day, finishedDay, market, snap, T1 } from "./fixtures.ts";

const M = market(0, { state: 1, live: false });
const account = (i: number) => addr(0x10_0000 + i);

function setup(o: { claimTraders?: boolean; claimMin?: bigint } = {}) {
  const discovery = new Discovery({ factory: addr(1), allowList: addr(2), pool: addr(3) }, 0n, {
    getLogs: async () => [],
  });
  const owed = new Map<string, bigint>();
  const broken = new Set<string>();
  const asked: string[] = [];
  const logged: string[] = [];
  const fields: Record<string, unknown>[] = [];
  const client = {
    readContract: async (p: { address: Address; args: [Address]; blockNumber: bigint }) => {
      const key = `${p.address}:${p.args[0]}`.toLowerCase();
      asked.push(key);
      expect(p.blockNumber).toBe(100n);
      if (broken.has(key)) throw new Error("no answer");
      return owed.get(key) ?? 0n;
    },
  };
  const payouts = new Payouts({
    client: client as never,
    contracts: { pool: addr(3) } as never,
    discovery,
    cfg: {
      claimTraders: o.claimTraders ?? true,
      claimMin: o.claimMin ?? 1n,
      claimMaxAgeDays: 90,
      rpcBatchSize: 100,
    },
    log: (_l, msg, f) => {
      logged.push(msg);
      fields.push(f ?? {});
    },
  });
  const s = snap({ now: CLOSE + 900, days: [finishedDay({ markets: [M], marketCount: 1 })] });
  const read = (waits: (k: string) => boolean = () => false, deadline = Date.now() + 10_000) =>
    payouts.read(s, waits, deadline);
  return { discovery, owed, broken, asked, logged, fields, payouts, s, read };
}
const key = (m: Address, a: Address) => `${m}:${a}`.toLowerCase();

describe("Payouts", () => {
  test("a tick asks a limited number, the next one goes on, and nobody is asked again once paid", async () => {
    const k = setup();
    const n = READS_PER_TICK * 2 + 500;
    k.discovery.traders.set(M.address, new Set(Array.from({ length: n }, (_, i) => account(i))));
    // Those who can claim are at the end.
    for (let i = n - 3; i < n; i++) k.owed.set(key(M.address, account(i)), 7n);
    expect((await k.read()).claims).toEqual([]);
    expect(k.asked).toHaveLength(READS_PER_TICK);
    await k.read();
    expect(new Set(k.asked).size).toBe(READS_PER_TICK * 2);
    expect(k.payouts.settled(M)).toBe(false);
    const due = await k.read();
    expect(due.claims).toEqual([
      { market: M.address, accounts: [n - 3, n - 2, n - 1].map(account) },
    ]);
    expect(k.payouts.settled(M)).toBe(false);
    k.payouts.markPaid(M.address, [n - 3, n - 2, n - 1].map(account));
    expect(k.payouts.settled(M)).toBe(true);
    k.asked.length = 0;
    expect(await k.read()).toEqual({ claims: [], receivers: [] });
    expect(k.asked).toEqual([]);
  });

  test("accounts that wait after a refusal do not take the turn of others", async () => {
    const k = setup();
    const [a, b] = [account(1), account(2)];
    k.discovery.traders.set(M.address, new Set([a, b]));
    for (const x of [a, b]) k.owed.set(key(M.address, x), 1n);
    const waits = (x: string) => x === claimKey(M.address, a);
    expect((await k.read(waits)).claims).toEqual([{ market: M.address, accounts: [b] }]);
    // It still waits for its money: the day is not finished.
    k.payouts.markPaid(M.address, [b]);
    expect(k.payouts.settled(M)).toBe(false);
  });

  test("a read that fails leaves its account for later, and the others are paid", async () => {
    const k = setup();
    const [a, b] = [account(1), account(2)];
    k.discovery.traders.set(M.address, new Set([a, b]));
    for (const x of [a, b]) k.owed.set(key(M.address, x), 1n);
    k.broken.add(key(M.address, a));
    expect((await k.read()).claims).toEqual([{ market: M.address, accounts: [b] }]);
    expect(k.logged).toEqual(["payouts not read; they wait for a later tick"]);
    k.broken.clear();
    expect((await k.read()).claims[0]?.accounts).toContain(a);
  });

  test("a thousand accounts that cannot be read do not keep the turn from the ones after them", async () => {
    const k = setup();
    const n = READS_PER_TICK + 1;
    k.discovery.traders.set(M.address, new Set(Array.from({ length: n }, (_, i) => account(i))));
    for (let i = 0; i < READS_PER_TICK; i++) k.broken.add(key(M.address, account(i)));
    k.owed.set(key(M.address, account(READS_PER_TICK)), 7n);
    expect((await k.read()).claims).toEqual([]);
    expect((await k.read()).claims).toEqual([
      { market: M.address, accounts: [account(READS_PER_TICK)] },
    ]);
  });

  test("a market that still trades is not asked, an older day only for claims that were refused", async () => {
    const k = setup();
    const trading = market(1);
    const [recent, ancient] = [addr(0x777), addr(0x778)];
    const s = snap({ now: CLOSE + 900, days: [day({ markets: [trading], marketCount: 1 })] });
    for (const m of [trading.address, recent, ancient])
      k.discovery.traders.set(m, new Set([account(1)]));
    k.discovery.markets.set(recent, { token: T1, dayId: D - 90 });
    k.discovery.markets.set(ancient, { token: T1, dayId: D - 91 });
    for (const m of [recent, ancient]) k.discovery.deferredClaims.set(m, new Set([account(2)]));
    await k.payouts.read(s, () => false, Date.now() + 1_000);
    expect(new Set(k.asked)).toEqual(new Set([key(recent, account(1)), key(recent, account(2))]));
  });

  test("refused withdrawals are asked too, and forgotten once paid; without CLAIM_TRADERS only those", async () => {
    const k = setup({ claimTraders: false });
    const [paid, owed] = [account(1), account(2)];
    k.discovery.traders.set(M.address, new Set([account(3)]));
    for (const r of [paid, owed]) k.discovery.deferredReceivers.add(r);
    k.owed.set(key(addr(3), owed), 9n);
    expect(await k.read()).toEqual({ claims: [], receivers: [owed] });
    expect([...k.discovery.deferredReceivers]).toEqual([owed]);
    expect(k.payouts.settled(M)).toBe(true);
  });

  test("a claim below CLAIM_MIN is left to its trader: named once, not asked again, and the day can be finished", async () => {
    const k = setup({ claimMin: 100_000n });
    const n = 30;
    const dust = Array.from({ length: n }, (_, i) => account(i));
    const [exact, winner] = [account(100), account(101)];
    k.discovery.traders.set(M.address, new Set([...dust, exact, winner]));
    for (const a of dust) k.owed.set(key(M.address, a), 3n);
    k.owed.set(key(M.address, dust[0] as Address), 99_999n);
    k.owed.set(key(M.address, exact), 100_000n);
    k.owed.set(key(M.address, winner), 5_000_000n);
    expect((await k.read()).claims).toEqual([{ market: M.address, accounts: [exact, winner] }]);
    expect(k.logged).toEqual(["claims below CLAIM_MIN are left to their traders"]);
    expect(k.fields[0]).toMatchObject({ market: M.address, claims: n, amount: 99_999n + 29n * 3n });
    expect(k.fields[0]?.accounts).toHaveLength(20);
    k.asked.length = 0;
    await k.read();
    expect(k.asked).toHaveLength(2);
    expect(k.logged).toHaveLength(1);
    k.payouts.markPaid(M.address, [exact, winner]);
    expect(k.payouts.settled(M)).toBe(true);
  });

  test("a refused withdrawal of the pool has no minimum", async () => {
    const k = setup({ claimMin: 100_000n });
    k.discovery.deferredReceivers.add(account(1));
    k.owed.set(key(addr(3), account(1)), 9n);
    expect((await k.read()).receivers).toEqual([account(1)]);
  });

  test("nothing is asked after the deadline", async () => {
    const k = setup();
    k.discovery.traders.set(M.address, new Set([account(1)]));
    await k.read(() => false, Date.now() - 1);
    expect(k.asked).toEqual([]);
  });
});
