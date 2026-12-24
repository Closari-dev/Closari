import { describe, expect, test } from "bun:test";
import { getCalendar, getHistory, getMarket, listMarkets, quote } from "../../src/tools/markets.ts";
import { isoTime } from "../../src/units.ts";
import { MARKET, MARKET_DETAIL, OWNER, QUOTE } from "../fixtures.ts";
import { connect, env, structured, textOf } from "../support.ts";

const tools = [getCalendar, listMarkets, getMarket, quote, getHistory];
const M = MARKET.address;

describe("market read tools", () => {
  test("closari_get_calendar passes the range", async () => {
    const s = await connect(
      [{ method: "GET", path: "/v1/calendar", body: env([{ date: "2026-11-25", dayId: 20782 }]) }],
      { tools },
    );
    const r = await s.client.callTool({
      name: "closari_get_calendar",
      arguments: { from: "2026-11-25", to: 20783 },
    });
    expect(r.isError).toBeFalsy();
    expect(s.calls[0]?.url.search).toBe("?from=2026-11-25&to=20783");
    expect(textOf(r).startsWith("1 calendar days from 2026-11-25 to 20783.")).toBe(true);
    await s.close();
  });
  test("closari_list_markets: filters, page size, implied chances", async () => {
    const s = await connect(
      [{ method: "GET", path: "/v1/markets", body: env([MARKET], { nextCursor: "c2" }) }],
      { tools },
    );
    const r = await s.client.callTool({
      name: "closari_list_markets",
      arguments: { ticker: "nvda", kind: "ABOVE" },
    });
    const q = s.calls[0]?.url.searchParams as URLSearchParams;
    expect([q.get("ticker"), q.get("kind"), q.get("limit")]).toEqual(["NVDA", "ABOVE", "20"]);
    const sc = structured<{
      nextCursor: string;
      display: { markets: { impliedChance: string[]; haltTime: string }[] };
    }>(r);
    expect(sc.nextCursor).toBe("c2");
    expect(sc.display.markets[0]?.impliedChance).toEqual(["0.3800", "0.6200"]);
    expect(sc.display.markets[0]?.haltTime).toBe(isoTime(MARKET.haltTs));
    expect(
      (await s.client.callTool({ name: "closari_list_markets", arguments: { limit: 101 } }))
        .isError,
    ).toBe(true);
    await s.close();
  });
  test("closari_get_market shows live implied chances and the rule", async () => {
    const s = await connect(
      [{ method: "GET", path: `/v1/markets/${M}`, body: env(MARKET_DETAIL) }],
      { tools },
    );
    const r = await s.client.callTool({
      name: "closari_get_market",
      arguments: { address: M.toLowerCase() },
    });
    expect(s.calls[0]?.url.pathname).toBe(`/v1/markets/${M}`);
    const sc = structured<{
      display: { impliedChance: string[] };
      data: { rule: { void: string } };
    }>(r);
    expect(sc.display.impliedChance).toEqual(["0.3760", "0.6241"]);
    expect(sc.data.rule.void).toContain("not at cost");
    await s.close();
  });
  // From the open until the result after the close a market keeps the state TRADING and takes no trade (M9 H1).
  test("a market says whether it can be traded now, not only its state", async () => {
    const halt = isoTime(MARKET.haltTs);
    const close = isoTime(MARKET.closeTs);
    for (const [now, state, open, want] of [
      [MARKET.haltTs - 1, "TRADING", true, `TRADING, open for trading until ${halt}.`],
      [
        MARKET.haltTs,
        "TRADING",
        false,
        `TRADING, but trading ended at ${halt}; the result follows after the close at ${close}.`,
      ],
      [MARKET.closeTs + 600, "RESOLVED", false, `RESOLVED; trading ended at ${halt}.`],
      // A guardian can void a market before its halt.
      [MARKET.haltTs - 1, "VOIDED", false, "VOIDED."],
    ] as const) {
      const detail = { ...MARKET_DETAIL, live: { ...MARKET_DETAIL.live, state } };
      const s = await connect([{ method: "GET", path: `/v1/markets/${M}`, body: env(detail) }], {
        tools,
        now: () => now,
      });
      const r = await s.client.callTool({ name: "closari_get_market", arguments: { address: M } });
      expect(textOf(r).startsWith(`NVDA ABOVE market for 2026-11-25, ${want}\n`)).toBe(true);
      const { display } = structured<{ display: Record<string, unknown> }>(r);
      expect([display.openForTrading, display.closeTime]).toEqual([open, close]);
      await s.close();
    }
  });
  test("a list says how many of its markets can be traded now", async () => {
    const list = [MARKET, { ...MARKET, haltTs: MARKET.haltTs + 86_400 }];
    for (const [now, open] of [
      [MARKET.haltTs - 1, [true, true]],
      [MARKET.haltTs, [false, true]],
      [MARKET.haltTs + 86_400, [false, false]],
    ] as const) {
      const s = await connect([{ method: "GET", path: "/v1/markets", body: env(list) }], {
        tools,
        now: () => now,
      });
      const r = await s.client.callTool({ name: "closari_list_markets", arguments: {} });
      const n = open.filter(Boolean).length;
      expect(textOf(r).startsWith(`2 markets, ${n} open for trading.`)).toBe(true);
      const { display } = structured<{ display: { markets: { openForTrading: boolean }[] } }>(r);
      expect(display.markets.map((m) => m.openForTrading)).toEqual([...open]);
      await s.close();
    }
  });
  test("closari_quote converts whole shares and formats the cost", async () => {
    const s = await connect([{ method: "GET", path: `/v1/markets/${M}/quote`, body: env(QUOTE) }], {
      tools,
    });
    const r = await s.client.callTool({
      name: "closari_quote",
      arguments: { address: M, outcome: 1, shares: "100", account: OWNER },
    });
    const q = s.calls[0]?.url.searchParams as URLSearchParams;
    expect([q.get("shares"), q.get("side"), q.get("outcome"), q.get("account")]).toEqual([
      "100000000",
      "buy",
      "1",
      OWNER,
    ]);
    expect(
      textOf(r).startsWith(
        "Quote at block 121: buying 100 shares of outcome 1 costs 62.72 USDG including a 0.312 USDG fee.",
      ),
    ).toBe(true);
    expect(structured<{ display: Record<string, unknown> }>(r).display).toMatchObject({
      total: "62.72 USDG",
      fee: "0.312 USDG",
      averagePrice: "0.6241",
      impliedChanceAfter: ["0.3720", "0.6280"],
    });
    expect(
      textOf(
        await s.client.callTool({
          name: "closari_quote",
          arguments: { address: M, outcome: 1, shares: "0" },
        }),
      ),
    ).toContain("BAD_INPUT");
    expect(
      (
        await s.client.callTool({
          name: "closari_quote",
          arguments: { address: M, outcome: 1, shares: "1.0000001" },
        })
      ).isError,
    ).toBe(true);
    expect(s.calls.length).toBe(1);
    await s.close();
  });
  test("closari_quote for a sell words the proceeds", async () => {
    const s = await connect(
      [
        {
          method: "GET",
          path: `/v1/markets/${M}/quote`,
          body: env({ ...QUOTE, side: "sell", total: "62097950" }),
        },
      ],
      { tools },
    );
    const r = await s.client.callTool({
      name: "closari_quote",
      arguments: { address: M, outcome: 1, shares: "100", side: "sell" },
    });
    expect(
      textOf(r).startsWith(
        "Quote at block 121: selling 100 shares of outcome 1 pays 62.09 USDG after a 0.312 USDG fee.",
      ),
    ).toBe(true);
    await s.close();
  });
  test("closari_get_history defaults to 1h", async () => {
    const s = await connect(
      [
        {
          method: "GET",
          path: `/v1/markets/${M}/history`,
          body: env({ interval: "1h", points: [] }),
        },
      ],
      { tools },
    );
    await s.client.callTool({
      name: "closari_get_history",
      arguments: { address: M, from: 1_795_600_000 },
    });
    expect(s.calls[0]?.url.search).toBe("?interval=1h&from=1795600000");
    await s.close();
  });
});
