// The mainnet's constants. The coin's domain is what a payment by signature is signed for, so it is worked out here and
// compared with the value that the chain gave.
import { expect, test } from "bun:test";
import { getAddress, hashDomain } from "viem";
import record from "../../../contracts/deployments/8453.json" with { type: "json" };
import {
  BASE,
  COIN,
  DEPLOYED,
  LAUNCH_STOCKS,
  type LaunchStock,
  sameStock,
  stockOf,
} from "../src/chain.ts";

test("USDC on Base: the domain separator is made of the name, the version, the chain and the address", () => {
  expect(
    hashDomain({
      domain: { ...COIN.eip712, chainId: BigInt(BASE.id), verifyingContract: COIN.address },
      types: {
        EIP712Domain: [
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
        ],
      },
    }),
  ).toBe(COIN.domainSeparator);
});

test("the factory and the pool are those of the deployment's record", () => {
  expect(record.chainId).toBe(BASE.id);
  expect({ ...DEPLOYED }).toEqual({
    factory: record.addresses.factory as typeof DEPLOYED.factory,
    pool: record.addresses.pool as typeof DEPLOYED.pool,
  });
});

test("the launch's stocks: each one once, with addresses that pass their checksum", () => {
  for (const key of ["ticker", "symbol", "token", "feed"] as const)
    expect(new Set(LAUNCH_STOCKS.map((s) => s[key].toLowerCase())).size).toBe(LAUNCH_STOCKS.length);
  for (const s of LAUNCH_STOCKS) {
    expect(s.symbol).toBe(`${s.ticker}c`);
    for (const a of [s.token, s.feed]) expect(getAddress(a.toLowerCase())).toBe(a);
  }
  expect(getAddress(COIN.address.toLowerCase())).toBe(COIN.address);
});

test("a stock is found by Coinbase's token and by Closari's reader contract, in any case", () => {
  const view = `0x${"Ab".repeat(20)}` as const;
  const [first, second] = LAUNCH_STOCKS as readonly [LaunchStock, LaunchStock];
  const stocks = [{ ...first, view }, second];
  expect(stockOf(view.toLowerCase(), stocks)?.ticker).toBe(first.ticker);
  expect(stockOf(first.token.toLowerCase(), stocks)?.ticker).toBe(first.ticker);
  expect(sameStock(view, first.token, stocks)).toBe(true);
  expect(sameStock(view, second.token, stocks)).toBe(false);
  // Without a reader contract nothing matches one, and two unknown addresses are no stock in common.
  expect(stockOf(view)).toBeUndefined();
  expect(sameStock(view, `0x${"12".repeat(20)}`)).toBe(false);
});
