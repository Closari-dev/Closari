// The mainnet's constants. The coin's domain is what a payment by signature is signed for, so it is worked out here and
// compared with the value that the chain gave.
import { expect, test } from "bun:test";
import { getAddress, hashDomain } from "viem";
import { BASE, COIN, LAUNCH_STOCKS } from "../src/chain.ts";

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

test("the launch's stocks: each one once, with addresses that pass their checksum", () => {
  for (const key of ["ticker", "symbol", "token", "feed"] as const)
    expect(new Set(LAUNCH_STOCKS.map((s) => s[key].toLowerCase())).size).toBe(LAUNCH_STOCKS.length);
  for (const s of LAUNCH_STOCKS) {
    expect(s.symbol).toBe(`${s.ticker}c`);
    for (const a of [s.token, s.feed]) expect(getAddress(a.toLowerCase())).toBe(a);
  }
  expect(getAddress(COIN.address.toLowerCase())).toBe(COIN.address);
});
