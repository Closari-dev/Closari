import { describe, expect, jest, test } from "bun:test";
import type { Sql } from "@closari/db";
import type { AlertBook } from "@closari/service";
import { domainSeparator, HttpRequestError, type PublicClient } from "viem";
import { matchDomain, PROBE_AGAIN_MS, UsdgService } from "../../src/trade/usdg.ts";

const USDC = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
describe("USDC EIP-712 domain (D35)", () => {
  test("matched with version 1 or 2; anything else is no match", () => {
    for (const version of ["1", "2"]) {
      const sep = domainSeparator({
        domain: { name: "USD Coin", version, chainId: 8453, verifyingContract: USDC },
      });
      expect(matchDomain(sep, "USD Coin", 8453, USDC)?.version).toBe(version);
    }
    const v3 = domainSeparator({
      domain: { name: "USD Coin", version: "3", chainId: 8453, verifyingContract: USDC },
    });
    expect(matchDomain(v3, "USD Coin", 8453, USDC)).toBeNull();
  });
});

describe("a read that fails at the start", () => {
  const sep = domainSeparator({
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC },
  });
  function setup(failing: string[]) {
    const state = { failing, separator: sep as string, open: new Set<string>() };
    const service = new UsdgService({
      client: {
        readContract: async ({ functionName: f }: { functionName: string }) => {
          if (state.failing.includes(f))
            throw new HttpRequestError({ url: "https://rpc.example", status: 503 });
          return { DOMAIN_SEPARATOR: state.separator, name: "USD Coin", authorizationState: false }[
            f
          ];
        },
      } as unknown as PublicClient,
      usdg: USDC,
      chainId: 8453,
      sql: Object.assign(async () => [], { json: (x: unknown) => x }) as unknown as Sql,
      alerts: {
        raise: async (key: string) => void state.open.add(key),
        clear: async (key: string) => void state.open.delete(key),
      } as unknown as AlertBook,
      log: () => {},
      probe: USDC,
      override: {},
    });
    return { service, state };
  }

  test("is made up for soon, without a restart, and is an alert until then", async () => {
    for (const failing of [["DOMAIN_SEPARATOR"], ["name"], ["name", "authorizationState"]]) {
      const { service, state } = setup(failing);
      jest.useFakeTimers();
      try {
        await service.init();
        expect([service.eip3009Ready(), [...state.open]]).toEqual([false, ["usdgProbeFailed"]]);
        service.start();
        state.failing = [];
        jest.advanceTimersByTime(PROBE_AGAIN_MS);
        jest.useRealTimers();
        await Bun.sleep(20);
        expect([service.eip3009Ready(), [...state.open]]).toEqual([true, []]);
      } finally {
        jest.useRealTimers();
        service.stop();
      }
    }
  });

  test("a domain that no version matches is an answer: no alert, and Permit2 it is", async () => {
    const { service, state } = setup([]);
    state.separator = `0x${"12".repeat(32)}`;
    await service.init();
    expect([service.eip3009Ready(), service.domain, [...state.open]]).toEqual([false, null, []]);
  });
});
