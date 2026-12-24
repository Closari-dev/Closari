import { describe, expect, test } from "bun:test";
import { type Address, getAddress, type PublicClient } from "viem";
import {
  CLOSED_TEXT,
  confirmEntryText,
  depositRefusal,
  depositState,
  entryOf,
  exitFigures,
  FROZEN_TEXT,
  FULL_TEXT,
  type PoolState,
  readPoolState,
  refusedEntryText,
  requestRefusal,
  sharesWorth,
} from "../../src/live/pool-state.ts";

const A = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const TEAM = A(0x7ea);
const USER = A(0x5e);
const U = 1_000_000n;
const NOW = 1_795_639_000;
const LEAST = 5n * U;

const state = (over: Partial<PoolState> = {}): PoolState => ({
  block: 10n,
  blockTs: NOW,
  cap: 10_000n * U,
  depositor: TEAM,
  navDeposit: 100n * U,
  navInstant: 100n * U,
  supply: 100n * U,
  freeCash: 100n * U,
  queueEstimate: 0n,
  exitFeeBps: 25,
  maxReservedBps: 2_000,
  exitFeeCapBps: 100,
  reservedCapBps: 5_000,
  minRequest: 10n * U,
  freezeFrom: null,
  tradedLive: 0n,
  shares: 0n,
  owed: 0n,
  usdg: 100_000n * U,
  ...over,
});

describe("deposit state", () => {
  test("open: the room is the cap less the pool's value for deposits", () => {
    expect(depositState(state(), USER)).toEqual({ kind: "open", room: 9_900n * U, pausesAt: null });
    expect(depositState(state(), null)).toMatchObject({ kind: "open", room: 9_900n * U });
  });

  test("closed at a cap of 0, and while nobody but the dead address holds shares", () => {
    expect(depositState(state({ cap: 0n }), USER)).toEqual({ kind: "closed" });
    expect(depositState(state({ supply: 0n }), USER)).toEqual({ kind: "closed" });
    expect(depositState(state({ supply: 1_000n }), USER)).toEqual({ kind: "closed" });
    expect(depositState(state({ supply: 1_001n }), USER).kind).toBe("open");
  });

  test("full at the cap and above it", () => {
    expect(depositState(state({ navDeposit: 10_000n * U }), USER)).toEqual({ kind: "full" });
    expect(depositState(state({ navDeposit: 10_001n * U }), USER)).toEqual({ kind: "full" });
    expect(depositState(state({ navDeposit: 10_000n * U - 1n }), USER)).toMatchObject({ room: 1n });
  });

  test("frozen from the freeze's own second, only while a traded market is open", () => {
    const at = (freezeFrom: number, tradedLive = 1n) =>
      depositState(state({ freezeFrom, tradedLive }), USER);
    expect(at(NOW)).toEqual({ kind: "frozen" });
    expect(at(NOW + 1)).toMatchObject({ kind: "open", pausesAt: NOW + 1 });
    expect(at(NOW, 0n)).toMatchObject({ kind: "open", pausesAt: null });
  });

  test("closed goes before frozen, frozen before full", () => {
    const frozen = { freezeFrom: NOW, tradedLive: 1n };
    expect(depositState(state({ ...frozen, cap: 0n }), USER).kind).toBe("closed");
    expect(depositState(state({ ...frozen, navDeposit: 20_000n * U }), USER).kind).toBe("frozen");
  });

  test("the cap does not hold for the team's own address; the freeze does", () => {
    const own = getAddress(TEAM);
    expect(depositState(state({ cap: 0n }), own)).toEqual({
      kind: "open",
      room: null,
      pausesAt: null,
    });
    expect(depositState(state({ cap: null, supply: 0n }), own).kind).toBe("open");
    expect(depositState(state({ freezeFrom: NOW, tradedLive: 1n }), own).kind).toBe("frozen");
  });

  test("a cap that could not be read is not an open pool", () => {
    expect(depositState(state({ cap: null }), USER)).toEqual({ kind: "unknown" });
    expect(depositRefusal(state({ cap: null }), USER, 10n * U, LEAST)).toContain(
      "could not be read",
    );
  });
});

describe("what an amount is refused for", () => {
  const full = 9_950n * U;
  const p = state({ navDeposit: full, navInstant: full, supply: full });
  test("above the cap it names the room that is left, to the unit", () => {
    expect(depositRefusal(p, USER, 50n * U, LEAST)).toBeNull();
    expect(depositRefusal(p, USER, 50n * U + 1n, LEAST)).toBe(
      "This is more than the pool's cap allows. There is room for 50.00 USDG.",
    );
  });
  test("under the least deposit, and more than the wallet has", () => {
    expect(depositRefusal(p, USER, LEAST, LEAST)).toBeNull();
    expect(depositRefusal(p, USER, LEAST - 1n, LEAST)).toBe("A deposit is at least 5.00 USDG.");
    expect(depositRefusal(p, TEAM, 1n, LEAST)).toBeNull();
    expect(depositRefusal(state({ usdg: 7n * U }), USER, 8n * U, LEAST)).toBe(
      "Your wallet holds 7.00 USDG.",
    );
    // Without a wallet there is no balance to compare with.
    expect(depositRefusal(state({ usdg: 0n }), null, 8n * U, LEAST)).toBeNull();
  });
  test("each state has its sentence, and each says that withdrawals stay open", () => {
    const of = (over: Partial<PoolState>) => depositRefusal(state(over), USER, 10n * U, LEAST);
    expect(of({ cap: 0n })).toBe(CLOSED_TEXT);
    expect(of({ freezeFrom: NOW, tradedLive: 1n })).toBe(FROZEN_TEXT);
    expect(of({ navDeposit: 10_000n * U })).toBe(FULL_TEXT);
    for (const t of [CLOSED_TEXT, FROZEN_TEXT, FULL_TEXT])
      expect(t).toContain("Withdrawals stay open.");
  });
});

describe("what a deposit is worth right after", () => {
  test("with no open trade it is worth what was paid", () => {
    expect(entryOf(50n * U, state())).toMatchObject({
      shares: 50n * U,
      worth: 50n * U,
      cost: "small",
    });
  });

  test("a push that costs 5.6% at once is refused, with the way out", () => {
    // 1,000 USDG into a pool that is worth 944 at the worst case for each 1,000 at the best.
    const p = state({ supply: 10_000n * U, navDeposit: 10_600n * U, navInstant: 9_945n * U });
    const e = entryOf(1_000n * U, { ...p });
    expect(Number(e.worth) / 1e6).toBeCloseTo(943.6, 0);
    expect(e.cost).toBe("refused");
    const roomy = { ...p, cap: 100_000n * U };
    expect(depositRefusal(roomy, USER, 1_000n * U, LEAST)).toBe(refusedEntryText(null));
    // 2026-11-25, 16:05 ET.
    expect(depositRefusal(roomy, USER, 1_000n * U, LEAST, 1_795_640_700)).toBe(
      "Open trades stretch the pool's price: this deposit would lose more than 3% at once. Try again after 16:05 ET, when the day is settled.",
    );
  });

  test("up to 1% is small, up to 3% needs a second yes, above is refused", () => {
    // The deposit is part of the pool then: worth = 100 × 100,100 / (navDeposit + 100).
    const cost = (navDeposit: bigint) =>
      entryOf(100n * U, { navDeposit, navInstant: 100_000n * U, supply: 100_000n * U }).cost;
    expect(cost(101_010n * U)).toBe("small");
    expect(cost(101_012n * U)).toBe("confirm");
    expect(cost(103_095n * U)).toBe("confirm");
    expect(cost(103_096n * U)).toBe("refused");
  });

  test("the second confirmation names both amounts", () => {
    expect(confirmEntryText(100n * U, 97_600_000n)).toBe(
      "Your deposit would be worth 97.60 USDG at once: 2.40 USDG go to those who are in the pool already. After the day's settlement this cost is gone.",
    );
  });

  test("the fewest shares are worth what was accepted; one less is not", () => {
    for (const [assets, least, navInstant, supply] of [
      [5n * U, 4_950_000n, 100n * U, 100n * U],
      [100n * U, 97_600_000n, 123_456_789n, 98_765_432n],
      [9_900n * U, 9_801n * U, 100n * U, 100n * U],
      [7_654_321n, 7_654_320n, 9_999_999_999n, 10_000_000_001n],
    ] as const) {
      const n = sharesWorth(least, assets, { navInstant, supply });
      const enough = (m: bigint) => m * (navInstant + assets) >= least * (supply + m);
      expect([enough(n), enough(n - 1n)]).toEqual([true, false]);
    }
  });
});

describe("exits", () => {
  test("a request under the contract's minimum is sent to the instant withdrawal", () => {
    const f = state({ navInstant: 90n * U });
    // 11.2 shares at 0.9 are worth 10.08 USDG, 11 shares 9.90.
    expect(requestRefusal(11_200_000n, f)).toBeNull();
    expect(requestRefusal(11n * U, f)).toBe(
      "A queued withdrawal must be worth at least 10.00 USDG; this one is worth 9.90 USDG now. Use the instant withdrawal: it has no minimum, and its fee is 0.25%.",
    );
  });
  test("an unread minimum stops nobody: the contract decides", () => {
    expect(requestRefusal(1n, state({ minRequest: null }))).toBeNull();
    expect(requestRefusal(1n, null)).toBeNull();
  });
  test("the chain's figures go before the API's", () => {
    const s = state();
    expect(exitFigures(s, null)).toBe(s);
    expect(exitFigures(null, null)).toBeNull();
  });
});

describe("the read", () => {
  const answers: Record<string, unknown> = {
    depositCap: 10_000n * U,
    depositor: TEAM,
    navDeposit: 100n * U,
    navInstant: 99n * U,
    totalSupply: 100n * U,
    freeCash: 90n * U,
    queuedAssetsEstimate: 0n,
    limits: [500, 2_000, 25],
    MIN_REQUEST: 10n * U,
    EXIT_FEE_BPS_CAP: 100,
    MAX_RESERVED_BPS_CAP: 5_000,
    freezeFrom: 2n ** 64n - 1n,
    tradedLiveMarkets: 0n,
    balanceOf: 5n,
    owedWithdrawal: 0n,
  };
  const reader = (over: Record<string, unknown> = {}) => {
    const blocks = new Set<bigint | undefined>();
    const client = {
      getBlock: async () => ({ number: 77n, timestamp: BigInt(NOW) }),
      readContract: async (c: { functionName: string; blockNumber?: bigint }) => {
        blocks.add(c.blockNumber);
        const v = c.functionName in over ? over[c.functionName] : answers[c.functionName];
        if (v instanceof Error) throw v;
        return v;
      },
    } as unknown as PublicClient;
    return { client, blocks };
  };
  const c = { pool: A(2), usdg: A(6) };

  test("everything comes from one block; the unset freeze is none", async () => {
    const r = reader();
    const p = await readPoolState(r.client, c, USER);
    expect([...r.blocks]).toEqual([77n]);
    expect(p).toMatchObject({ block: 77n, blockTs: NOW, freezeFrom: null, exitFeeBps: 25 });
    expect(p).toMatchObject({ maxReservedBps: 2_000, minRequest: 10n * U, shares: 5n });
  });
  test("an unreadable cap or minimum leaves the exits' figures; anything else fails the read", async () => {
    const refused = new Error("reverted");
    const p = await readPoolState(
      reader({ depositCap: refused, MIN_REQUEST: refused }).client,
      c,
      USER,
    );
    expect(p).toMatchObject({ cap: null, minRequest: null, navInstant: 99n * U, shares: 5n });
    await expect(readPoolState(reader({ navInstant: refused }).client, c, USER)).rejects.toThrow();
  });
});
