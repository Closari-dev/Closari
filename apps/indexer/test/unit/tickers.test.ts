import { describe, expect, test } from "bun:test";
import {
  assetsConfigPath,
  loadAssetsConfig,
  TickerBook,
  tickerOfDescription,
} from "../../src/tickers.ts";
import { A } from "../support/index.ts";

const book = (
  chainId = 31337,
  symbols: Record<string, string> = {},
  descriptions: Record<string, string> = {},
) =>
  new TickerBook({
    chainId,
    config: new Map([[A(1).toLowerCase(), "NVDA"]]),
    symbol: async (t) => symbols[t] ?? null,
    description: async (f) => descriptions[f] ?? null,
  });

describe("TickerBook", () => {
  test("config, then symbol, then the local feed description, then the address", async () => {
    const b = book(31337, { [A(2)]: "aapl" }, { [A(0xf3)]: "RHTSLA / USD", [A(0xf4)]: "Other" });
    expect(await b.resolve(A(1), A(0xf9))).toEqual({ ticker: "NVDA", source: "config" });
    expect(await b.resolve(A(2), A(0xf9))).toEqual({ ticker: "AAPL", source: "symbol" });
    expect(await b.resolve(A(3), A(0xf3))).toEqual({ ticker: "TSLA", source: "local" });
    expect((await b.resolve(A(4), A(0xf4))).source).toBe("address");
  });
  test("the description rule is for chain 31337 only, and a taken ticker falls through", async () => {
    expect(
      (await book(4663, {}, { [A(0xf3)]: "RHTSLA / USD" }).resolve(A(3), A(0xf3))).source,
    ).toBe("address");
    const b = book(31337, {}, { [A(0xf1)]: "RHNVDA / USD" });
    await b.resolve(A(1), A(0xf1));
    expect(await b.resolve(A(5), A(0xf1))).toEqual({ ticker: "T00000000", source: "address" });
  });
  test("DeployLocal's feed names give the ticker; anything else gives none", () => {
    expect(tickerOfDescription("RHSPY / USD")).toBe("SPY");
    expect(tickerOfDescription(" RHBRK.B / USD ")).toBe("BRK.B");
    for (const d of ["Robinhood SPY / USD", "RHSPY/USD", "RH / USD", null])
      expect(tickerOfDescription(d)).toBeNull();
  });
  test("the 4663 config maps tokens to tickers", () => {
    const m = loadAssetsConfig(assetsConfigPath(4663));
    expect(m.get("0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec")).toBe("NVDA");
  });
});
