import { expect, test } from "bun:test";
import { chain } from "@closari/core";
import old from "../../../../contracts/config/assets.4663.json";
import config from "../../../../contracts/config/assets.8453.json";
import { assetsOf, BASE, chainOf, ROBINHOOD } from "../../src/chains.ts";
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

test("what the contracts configure and what the site lists is the same stock", () => {
  expect(chain.LAUNCH_STOCKS.map((x) => x.ticker).sort()).toEqual(
    [...(PROFILES.launch.stocks as string[])].sort(),
  );
  for (const { ticker, token, feed } of chain.LAUNCH_STOCKS) {
    const mine = BASE.assets[ticker];
    expect(mine?.token.toLowerCase(), ticker).toBe(token.toLowerCase());
    expect(mine?.clFeed.toLowerCase(), ticker).toBe(feed.toLowerCase());
  }
});

test("a stock without a strike step is an error, not a guess", () => {
  const { INTC: _, ...rest } = config.tickPrice8;
  expect(() => assetsOf({ ...config, tickPrice8: rest })).toThrow(
    "no strike step is configured for INTC on Base",
  );
});

test("a stock that both chains configure has one volatility", () => {
  const both = Object.keys(old.volBps).filter((t) => t in config.volBps);
  expect(both.length).toBeGreaterThan(3);
  for (const t of both)
    expect((old.volBps as Record<string, number>)[t], t).toBe(
      (config.volBps as Record<string, number>)[t],
    );
});

test("a dataset without a chain is of Robinhood Chain, and an unknown chain is an error", () => {
  expect(chainOf()).toBe(ROBINHOOD);
  expect(chainOf(8453)).toBe(BASE);
  expect(() => chainOf(1)).toThrow("chain 1");
});
