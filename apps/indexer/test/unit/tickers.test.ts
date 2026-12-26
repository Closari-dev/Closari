import { describe, expect, test } from "bun:test";
import { chain } from "@closari/core";
import type { Address } from "viem";
import {
  assetsConfigPath,
  assetsOf,
  loadAssetsConfig,
  TickerBook,
  tickerOfDescription,
} from "../../src/tickers.ts";
import { A } from "../support/index.ts";

const book = (
  chainId = 31337,
  symbols: Record<string, string> = {},
  descriptions: Record<string, string> = {},
  views: Record<string, Address> = {},
) =>
  new TickerBook({
    chainId,
    config: new Map([[A(1).toLowerCase(), "NVDA"]]),
    symbol: async (t) => symbols[t] ?? null,
    description: async (f) => descriptions[f] ?? null,
    stockToken: async (a) => views[a] ?? null,
  });

describe("TickerBook", () => {
  test("config, then symbol, then the local feed description, then the address", async () => {
    const b = book(31337, { [A(2)]: "aapl" }, { [A(0xf3)]: "RHTSLA / USD", [A(0xf4)]: "Other" });
    expect(await b.resolve(A(1), A(0xf9))).toEqual({
      ticker: "NVDA",
      source: "config",
      stockToken: null,
    });
    expect(await b.resolve(A(2), A(0xf9))).toEqual({
      ticker: "AAPL",
      source: "symbol",
      stockToken: null,
    });
    expect(await b.resolve(A(3), A(0xf3))).toEqual({
      ticker: "TSLA",
      source: "local",
      stockToken: null,
    });
    expect((await b.resolve(A(4), A(0xf4))).source).toBe("address");
  });
  test("the description rule is for chain 31337 only, and a taken ticker falls through", async () => {
    expect(
      (await book(8453, {}, { [A(0xf3)]: "RHTSLA / USD" }).resolve(A(3), A(0xf3))).source,
    ).toBe("address");
    const b = book(31337, {}, { [A(0xf1)]: "RHNVDA / USD" });
    await b.resolve(A(1), A(0xf1));
    expect(await b.resolve(A(5), A(0xf1))).toEqual({
      ticker: "T00000000",
      source: "address",
      stockToken: null,
    });
  });
  test("DeployLocal's feed names give the ticker; anything else gives none", () => {
    expect(tickerOfDescription("RHSPY / USD")).toBe("SPY");
    expect(tickerOfDescription(" RHBRK.B / USD ")).toBe("BRK.B");
    for (const d of ["Robinhood SPY / USD", "RHSPY/USD", "RH / USD", null])
      expect(tickerOfDescription(d)).toBeNull();
  });
  test("behind a view the stock token gives the ticker: by core's list on Base, else by its own symbol", async () => {
    const NVDAc = chain.LAUNCH_STOCKS[0]?.token as Address;
    const views = { [A(7)]: NVDAc, [A(8)]: A(0x88) };
    const b = new TickerBook({
      chainId: 8453,
      config: assetsOf(8453),
      symbol: async (t) => (t === A(0x88) ? "ZZZc" : "NVDAc"),
      description: async () => null,
      stockToken: async (a) => views[a] ?? null,
    });
    expect(await b.resolve(A(7), A(0xf1))).toEqual({
      ticker: "NVDA",
      source: "config",
      stockToken: NVDAc,
    });
    expect(await b.resolve(A(8), A(0xf1))).toMatchObject({ ticker: "ZZZ", stockToken: A(0x88) });
  });
  test("the file of a chain names its addresses; a chain without a file has none, and Base has the launch's", () => {
    // Core and the contracts' file say the same of the launch's stocks.
    for (const s of chain.LAUNCH_STOCKS)
      expect(loadAssetsConfig(assetsConfigPath(chain.BASE.id)).get(s.token.toLowerCase())).toBe(
        s.ticker,
      );
    expect(assetsOf(31337).size).toBe(0);
    // The file also knows a stock that joins later.
    expect([...assetsOf(8453).values()]).toEqual(
      expect.arrayContaining(chain.LAUNCH_STOCKS.map((s) => s.ticker)),
    );
  });
});
