import { describe, expect, test } from "bun:test";
import { keccak256, toBytes } from "viem";
import { assetsConfigPath, loadAssetsConfig, TickerBook } from "../../src/tickers.ts";
import { A } from "../support/index.ts";

const pyth = (t: string) => keccak256(toBytes(`local:${t}`));
const book = (chainId = 31337, symbols: Record<string, string> = {}) =>
  new TickerBook({
    chainId,
    config: new Map([[A(1).toLowerCase(), "NVDA"]]),
    local: ["NVDA", "TSLA", "SPY"],
    symbol: async (t) => symbols[t] ?? null,
  });

describe("TickerBook", () => {
  test("config, then symbol, then the local pythId rule, then the address", async () => {
    const b = book(31337, { [A(2)]: "aapl" });
    expect(await b.resolve(A(1), pyth("X"))).toEqual({ ticker: "NVDA", source: "config" });
    expect(await b.resolve(A(2), pyth("X"))).toEqual({ ticker: "AAPL", source: "symbol" });
    expect(await b.resolve(A(3), pyth("TSLA"))).toEqual({ ticker: "TSLA", source: "local" });
    expect((await b.resolve(A(4), pyth("X"))).source).toBe("address");
  });
  test("the local rule is for chain 31337 only, and a taken ticker falls through", async () => {
    expect((await book(4663).resolve(A(3), pyth("TSLA"))).source).toBe("address");
    const b = book();
    await b.resolve(A(1), pyth("NVDA"));
    expect(await b.resolve(A(5), pyth("NVDA"))).toEqual({ ticker: "T00000000", source: "address" });
  });
  test("the 4663 config maps tokens to tickers", () => {
    const m = loadAssetsConfig(assetsConfigPath(4663));
    expect(m.get("0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec")).toBe("NVDA");
  });
});
