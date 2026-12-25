// Trading ends when the session opens, and the result comes after the close: for 6.5 hours a market has the state
// TRADING and takes no trade (M9 H1).
import { describe, expect, test } from "bun:test";
import { calendar } from "@closari/core";
import { CONTRACTS } from "@closari/indexer/testing";
import type { Address } from "viem";
import { rpcChain } from "../../src/chain.ts";
import { GEO_OPEN } from "../../src/copy/geo.ts";
import { toApiError } from "../../src/errors.ts";
import { HEAD_MS } from "../../src/reads.ts";
import {
  assertChainOnTime,
  LATE_LIMIT_S,
  type MarketMeta,
  quoteAt,
} from "../../src/trade/quote.ts";
import { stubChain } from "../support.ts";

const MARKET = `0x${"41".repeat(20)}` as Address;
const session = calendar.sessionFor("2026-12-28") as calendar.Session;
const meta: MarketMeta = {
  address: MARKET,
  token: MARKET,
  dayId: session.dayId,
  kind: 0,
  n: 2,
  bWad: 1_000n * 10n ** 18n,
  openTs: session.openTs,
  haltTs: calendar.haltTs(session),
  closeTs: session.closeTs,
  multiplier: 10n ** 18n,
};
const ANSWERS: Record<string, unknown> = {
  state: 0,
  prices: [5n * 10n ** 17n, 5n * 10n ** 17n],
  quoteBuy: [500_000n, 2_500n],
  quoteSell: [500_000n, 2_500n],
  uiMultiplier: 10n ** 18n,
};
type Clock = { chainId: number; now: () => number };
/** Local chains keep a time of their own: the wall clock says nothing there. */
const LOCAL: Clock = { chainId: 31_337, now: () => session.closeTs + 86_400 };
const quote = (timestamp: number, side: "buy" | "sell", clock = LOCAL) => {
  const deps = {
    ...clock,
    client: { readContract: async (q: { functionName: string }) => ANSWERS[q.functionName] },
    chain: stubChain({ head: async () => ({ number: 40n, timestamp }) }),
  } as never;
  return quoteAt(deps, meta, { outcome: 1, shares: 1_000_000n, side }).then(
    (q) => ({ rampActive: q.rampActive }),
    (e: unknown) => {
      const x = toApiError(e);
      return { code: x.code, details: x.details };
    },
  );
};

describe("the halt", () => {
  test("a market trades until the session opens, with the higher fee in the last half hour", async () => {
    expect(await quote(session.openTs - 1_801, "buy")).toEqual({ rampActive: false });
    expect(await quote(session.openTs - 1_800, "buy")).toEqual({ rampActive: true });
    expect(await quote(session.openTs - 1, "sell")).toEqual({ rampActive: true });
  });

  test("from the open on, buys and sells are refused, with the time of the close", async () => {
    const refused = {
      code: "MARKET_HALTED" as const,
      details: { market: MARKET, haltTs: session.openTs, closeTs: session.closeTs },
    };
    for (const at of [session.openTs, session.openTs + 3 * 3_600, session.closeTs + 60])
      for (const side of ["buy", "sell"] as const) expect(await quote(at, side)).toEqual(refused);
  });

  test("a node that lags or stands still keeps no market open: the wall clock counts as well", async () => {
    const at = (now: number, chainId = 46_630): Clock => ({ chainId, now: () => now });
    const stale = session.openTs - 600;
    expect(await quote(stale, "buy", at(session.openTs - 1))).toEqual({ rampActive: true });
    for (const now of [session.openTs, session.closeTs])
      expect(await quote(stale, "buy", at(now))).toMatchObject({ code: "MARKET_HALTED" });
    // On Base such a chain is late, and nothing is quoted at all.
    for (const now of [session.openTs - 1, session.openTs])
      expect(await quote(stale, "buy", at(now, 8_453))).toMatchObject({ code: "CHAIN_TIME_LATE" });
    expect(await quote(session.openTs - 10, "buy", at(session.openTs, 8_453))).toMatchObject({
      code: "MARKET_HALTED",
    });
    // A server whose clock is behind does not reopen it either.
    expect(await quote(session.openTs, "sell", at(stale))).toMatchObject({
      code: "MARKET_HALTED",
    });
  });

  test("the API uses a head again for half a second, then asks for a new one", async () => {
    let asked = 0;
    const getBlock = async () => ({ number: BigInt(++asked), timestamp: 1n });
    const chain = rpcChain({ getBlock } as never, CONTRACTS);
    const numbers = [(await chain.head()).number, (await chain.head()).number];
    await Bun.sleep(HEAD_MS + 20);
    expect([...numbers, (await chain.head()).number]).toEqual([1n, 1n, 2n]);
  });

  test("the geofence note promises no exit that a halted market does not give", () => {
    expect(GEO_OPEN).not.toContain("always");
    expect(GEO_OPEN).toContain("until the market's trading ends");
  });
});

test("a chain that runs behind real time: no quote and no relay, by the real time and not by this server's clock", () => {
  const head = { timestamp: 1_000 };
  const late = (chainId: number, now: number, realTime?: () => number) => () =>
    assertChainOnTime({ chainId, now: () => now, realTime }, head);
  expect(late(8453, 1_000 + LATE_LIMIT_S)).not.toThrow();
  expect(late(8453, 1_001 + LATE_LIMIT_S)).toThrow(
    expect.objectContaining({ code: "CHAIN_TIME_LATE" }),
  );
  // This server's clock is a minute ahead: the chain is on time.
  expect(late(8453, 1_060, () => 1_001)).not.toThrow();
  // Or a minute behind, and the chain is late.
  expect(late(8453, 1_000, () => 1_060)).toThrow();
  // A local chain has a time of its own, and the test network stands still while nobody sends anything.
  for (const chainId of [31337, 46630]) expect(late(chainId, 9_999)).not.toThrow();
});
