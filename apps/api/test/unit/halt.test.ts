// Trading ends when the session opens, and the result comes after the close: for 6.5 hours a market has the state
// TRADING and takes no trade (M9 H1).
import { describe, expect, test } from "bun:test";
import { calendar } from "@closari/core";
import type { Address } from "viem";
import { GEO_OPEN } from "../../src/copy/geo.ts";
import { toApiError } from "../../src/errors.ts";
import { type MarketMeta, quoteAt } from "../../src/trade/quote.ts";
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
};
const ANSWERS: Record<string, unknown> = {
  state: 0,
  prices: [5n * 10n ** 17n, 5n * 10n ** 17n],
  quoteBuy: [500_000n, 2_500n],
  quoteSell: [500_000n, 2_500n],
};
const quote = (timestamp: number, side: "buy" | "sell") => {
  const deps = {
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

  test("the geofence note promises no exit that a halted market does not give", () => {
    expect(GEO_OPEN).not.toContain("always");
    expect(GEO_OPEN).toContain("until the market's trading ends");
  });
});
