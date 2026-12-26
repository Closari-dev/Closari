import { expect, test } from "bun:test";
import config from "../../../../contracts/config/assets.8453.json";
import { BASE, chainOf, ROBINHOOD } from "../../src/chains.ts";
import { PROFILES, volBpsOf } from "../../src/settings.ts";

test("every launch stock has its token, feed, step and volatility on Base", () => {
  const stocks = PROFILES.launch.stocks as string[];
  expect(stocks).toHaveLength(6);
  for (const t of stocks) expect(BASE.assets[t], t).toBeDefined();
  const steps = Object.fromEntries(stocks.map((t) => [t, BASE.assets[t]?.tickPrice8]));
  expect(steps).toEqual({
    NVDA: "50000000",
    TSLA: "50000000",
    AMZN: "50000000",
    GOOGL: "50000000",
    INTC: "10000000",
    MSTR: "10000000",
  });
  expect(stocks.map(volBpsOf)).toEqual([300, 380, 190, 175, 350, 580]);
});

test("where the contracts' configuration names a stock too, both say the same", () => {
  const { assets, volBps, tickPrice8 } = config as {
    assets: Record<string, { token: string; clFeed: string }>;
    volBps: Record<string, number>;
    tickPrice8: number | Record<string, number>;
  };
  let compared = 0;
  for (const [ticker, theirs] of Object.entries(assets)) {
    const mine = BASE.assets[ticker];
    if (!mine) continue;
    compared += 1;
    expect(mine.token.toLowerCase(), ticker).toBe(theirs.token.toLowerCase());
    expect(mine.clFeed.toLowerCase(), ticker).toBe(theirs.clFeed.toLowerCase());
    expect(volBpsOf(ticker), ticker).toBe(volBps[ticker] as number);
    const step = typeof tickPrice8 === "number" ? tickPrice8 : tickPrice8[ticker];
    expect(mine.tickPrice8, ticker).toBe(String(step));
  }
  expect(compared).toBeGreaterThan(3);
});

test("a dataset without a chain is of Robinhood Chain, and an unknown chain is an error", () => {
  expect(chainOf()).toBe(ROBINHOOD);
  expect(chainOf(8453)).toBe(BASE);
  expect(() => chainOf(1)).toThrow("chain 1");
});
