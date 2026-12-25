import { describe, expect, test } from "bun:test";
import { domainSeparator } from "viem";
import { matchDomain } from "../../src/trade/usdg.ts";

const USDC = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
describe("USDC EIP-712 domain (D35)", () => {
  test("matched with version 1 or 2; anything else is no match", () => {
    for (const version of ["1", "2"]) {
      const sep = domainSeparator({
        domain: { name: "Global Dollar", version, chainId: 4663, verifyingContract: USDC },
      });
      expect(matchDomain(sep, "Global Dollar", 4663, USDC)?.version).toBe(version);
    }
    const v3 = domainSeparator({
      domain: { name: "Global Dollar", version: "3", chainId: 4663, verifyingContract: USDC },
    });
    expect(matchDomain(v3, "Global Dollar", 4663, USDC)).toBeNull();
  });
});
