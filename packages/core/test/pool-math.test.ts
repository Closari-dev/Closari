import { describe, expect, test } from "bun:test";
import { poolMath as M } from "../src/index.ts";

const USDG = 1_000_000n;
/** The contract's steps, one after the other. */
const deposited = (p: M.PoolValue, assets: bigint, shares: bigint) =>
  (shares * (p.navInstant + assets)) / (p.totalSupply + shares);

describe("depositQuote", () => {
  test("nothing traded: the shares are worth what was paid", () => {
    const p = { totalSupply: 100n * USDG, navInstant: 100n * USDG, navDeposit: 100n * USDG };
    const q = M.depositQuote(p, 50n * USDG);
    expect([q.shares, q.worth, q.fair]).toEqual([50n * USDG, 50n * USDG, true]);
    // After the pool has lost a fifth a share costs less, and the worth stays.
    const lost = { ...p, navInstant: 80n * USDG, navDeposit: 80n * USDG };
    expect(M.depositQuote(lost, 40n * USDG)).toMatchObject({
      shares: 50n * USDG,
      worth: 40n * USDG,
      fair: true,
    });
  });

  test("a price stretched by open trades is not fair: 1,000 USDG into a pool of 200 would be worth about 944", () => {
    const p = { totalSupply: 200n * USDG, navInstant: 133_124_000n, navDeposit: 200n * USDG };
    const q = M.depositQuote(p, 1_000n * USDG);
    expect(q.fair).toBe(false);
    expect(q.worth).toBe(deposited(p, 1_000n * USDG, q.shares));
    expect(q.worth / 10_000n).toBe(94_427n); // 944.27
    expect([q.cost, q.costBps > 100]).toEqual([1_000n * USDG - q.worth, true]);
  });

  test("one small trade in a pool of 100 costs a deposit between 1% and 3%: only for whoever agrees to it", () => {
    const p = { totalSupply: 100n * USDG, navInstant: 98_800_000n, navDeposit: 100_600_000n };
    const [strict, agreed] = [100, M.MAX_ENTRY_COST_BPS].map((c) =>
      M.depositQuote(p, 20n * USDG, c),
    );
    expect([strict?.fair, agreed?.fair]).toEqual([false, true]);
    expect(agreed?.costBps).toBeGreaterThan(100);
    expect(agreed?.costBps).toBeLessThanOrEqual(300);
    expect(M.depositQuote(p, 20n * USDG)).toEqual(strict as M.DepositQuote);
    expect((agreed as M.DepositQuote).minShares).toBeLessThan((strict as M.DepositQuote).minShares);
    // Whoever agrees to 3% leaves nobody 3% to take: at most a thousandth of the shares.
    const { shares, minShares } = agreed as M.DepositQuote;
    expect(minShares * 1_000n).toBeGreaterThanOrEqual(shares * 999n);
  });

  test("minShares: 99.9% of the shares now, or more where the allowed cost asks for more", () => {
    let byCost = 0;
    for (const [supply, instant, best] of [
      [200_000n, 199_000n, 201_000n],
      [100_000n, 95_000n, 96_000n],
      [10_000_000n, 9_000_000n, 9_010_000n],
      // The cost lies just within 1%: the cost decides.
      [100_000n, 98_900n, 100_000n],
    ] as const) {
      const p = {
        totalSupply: supply * 1_000n,
        navInstant: instant * 1_000n,
        navDeposit: best * 1_000n,
      };
      for (const assets of [2n * USDG, 12n * USDG, 77_777_777n, 9_000n * USDG])
        for (const maxCostBps of [100, 300]) {
          const { minShares: m, shares, fair } = M.depositQuote(p, assets, maxCostBps);
          const floor = (shares * 9_990n + 9_999n) / 10_000n;
          const least = assets * BigInt(10_000 - maxCostBps);
          expect(m).toBeGreaterThanOrEqual(floor);
          expect(deposited(p, assets, m + 1n) * 10_000n).toBeGreaterThanOrEqual(least);
          if (m > floor) {
            byCost++;
            expect(deposited(p, assets, m - 2n) * 10_000n).toBeLessThan(least);
          }
          expect(fair).toBe(shares >= m);
        }
    }
    expect(byCost).toBeGreaterThan(0);
  });

  test("the opening deposit, and pools that take none", () => {
    const none = { totalSupply: 0n, navInstant: 0n, navDeposit: 0n };
    expect(M.depositQuote(none, 100n * USDG)).toMatchObject({ shares: 99_999_000n, fair: true });
    expect(M.depositQuote(none, 1_000n).fair).toBe(false);
    expect(M.depositQuote({ ...none, totalSupply: 5n }, 100n * USDG).fair).toBe(false);
  });
});

test("exitQuote: the fee is rounded up as in the contract, and the least amount is 0.5% below", () => {
  const p = { totalSupply: 100n * USDG, navInstant: 90n * USDG };
  expect(M.exitQuote(p, 10n * USDG, 25)).toEqual({
    assets: 8_977_500n,
    fee: 22_500n,
    minAssets: 8_932_612n,
  });
  expect(M.exitQuote(p, 1n, 25)).toEqual({ assets: 0n, fee: 0n, minAssets: 0n });
  expect(M.exitQuote(p, 3n, 25)).toEqual({ assets: 1n, fee: 1n, minAssets: 0n });
});
