import { describe, expect, test } from "bun:test";
import { type ApiClient, ApiError } from "../../src/live/api/client.ts";
import type {
  ApiMarket,
  ApiMarketDetail,
  ApiTrade,
  History,
  HistoryBucket,
  IntentStatus,
} from "../../src/live/api/types.ts";
import { CHECKING, DIFFERS, UNREAD } from "../../src/live/chain/settings.ts";
import {
  addToBars,
  afterError,
  apiBlockTs,
  BAD_SHARES,
  bAsShares,
  barsAfter,
  CONTRACTS_ERROR,
  CONTRACTS_LOADING,
  chartEnd,
  defaultOutcome,
  feeShare,
  fillToProve,
  flowErrorText,
  guardText,
  HALTED,
  historyPoints,
  historyQuery,
  intentAnswer,
  isLate,
  type LiveBar,
  laterDay,
  laterTs,
  liveMarket,
  loadDay,
  marketsOfDay,
  markValue,
  mergeTrades,
  NETWORK,
  NOT_FILLED_TEXT,
  NOT_TRADING,
  POSITIONS_LOADING,
  paperPath,
  parseSelection,
  pastLimit,
  positionLabel,
  positionMark,
  priceAfter,
  quoteNote,
  type ReasonInput,
  railTickers,
  rangeLookups,
  readSlippage,
  referenceMarket,
  referencePrice,
  refusalText,
  relayPathText,
  reviewLimit,
  type SignedBuy,
  type SignedInput,
  SLIPPAGE_KEY,
  saveSlippage,
  settlementHeading,
  settlementPriceText,
  signedHash,
  signedNext,
  signedOrderOpen,
  signedPolls,
  signedText,
  slippageFromInput,
  stateBadge,
  terminalPath,
  ticketClock,
  ticketReason,
  tieText,
  tooSmallToRelay,
  toPoints,
  tradeCash,
  UNCONFIRMED_TEXT,
  USED_TEXT,
  withLive,
} from "../../src/live/desk.ts";
import { NO_COUNTRY_BUY, REGION_BUY } from "../../src/live/geo.ts";
import { RelayRefused } from "../../src/live/tx/flows.ts";
import { GuardError } from "../../src/live/tx/guard.ts";
import { TxError } from "../../src/live/tx/send.ts";
import intentFixture from "../fixtures/api/intent.json" with { type: "json" };
import marketsFixture from "../fixtures/api/markets.json" with { type: "json" };
import tradesFixture from "../fixtures/api/trades.json" with { type: "json" };

const LIST = marketsFixture.data as unknown as ApiMarket[];
const TRADES = tradesFixture.data as ApiTrade[];
const withDate = (m: ApiMarket, date: string): ApiMarket => ({ ...m, date });
const first = LIST[0] as ApiMarket;

describe("parseSelection", () => {
  test("reads ticker, format, level, market and outcome", () => {
    const a = "0x9277f2e1AF9643D959bdB6a411d1AbcDef18DC74";
    expect(parseSelection(`/terminal/tsla?format=Strike&level=-300&market=${a}&outcome=1`)).toEqual(
      { ticker: "TSLA", format: "Strike", level: -300, address: a, outcome: 1, date: null },
    );
  });
  test("a day the link names", () => {
    expect(parseSelection("/terminal/tsla?date=2026-11-27").date).toBe("2026-11-27");
    expect(parseSelection("/terminal/tsla?date=tomorrow").date).toBeNull();
    const path = terminalPath("TSLA", { format: "Strike", level: -150, date: "2026-11-27" });
    expect(path).toBe("/terminal/tsla?level=-150&date=2026-11-27");
    expect(terminalPath("TSLA", { date: null })).toBe("/terminal/tsla");
  });
  test("defaults and bad values", () => {
    expect(parseSelection("/terminal")).toEqual({
      ticker: "NVDA",
      format: "Strike",
      level: null,
      address: null,
      outcome: null,
      date: null,
    });
    const s = parseSelection("/terminal/nvda?format=Range&level=100&market=0x12&outcome=-1");
    expect(s.format).toBe("Range");
    expect(s.level).toBeNull(); // levels apply to Strike only
    expect(s.address).toBeNull();
    expect(s.outcome).toBeNull();
    expect(parseSelection("/terminal/nvda?format=Up%2Fdown").format).toBe("Strike"); // no such format any more
    expect(parseSelection("/terminal/nvda?format=Nope&level=400").level).toBeNull();
    expect(parseSelection("/terminal/nvda?level=0").level).toBe(0);
    expect(parseSelection("/terminal/nvda").level).toBeNull();
  });
});

describe("terminalPath", () => {
  test("omits defaults, keeps the rest", () => {
    expect(terminalPath("NVDA", { format: "Strike", level: 150 })).toBe("/terminal/nvda");
    expect(terminalPath("NVDA", { format: "Strike", level: -500 })).toBe(
      "/terminal/nvda?level=-500",
    );
    expect(terminalPath("TSLA", { format: "Range", level: 300 })).toBe(
      "/terminal/tsla?format=Range",
    );
    expect(parseSelection(terminalPath("TSLA", { format: "Range" })).format).toBe("Range");
  });
});

describe("marketsOfDay", () => {
  const mixed = [withDate(first, "2026-11-26"), ...LIST.slice(1, 3), withDate(first, "2026-11-24")];
  test("earliest for the TRADING list, latest for the full list", () => {
    expect(marketsOfDay(mixed, "earliest").map((m) => m.date)).toEqual(["2026-11-24"]);
    expect(marketsOfDay(mixed, "latest").map((m) => m.date)).toEqual(["2026-11-26"]);
    expect(marketsOfDay([], "latest")).toEqual([]);
  });
});

describe("loadDay", () => {
  const [a, b, c] = LIST as [ApiMarket, ApiMarket, ApiMarket];
  const today = "2026-11-25";
  const next = "2026-11-27";
  const ended = (m: ApiMarket): ApiMarket => ({
    ...m,
    state: "RESOLVED",
    winner: 1,
    settlePrice8: "19014725000",
  });
  /** markets.list over a fixed list: newest day at the top, filtered by date and state as the API does. */
  const apiOf = (list: ApiMarket[]) => {
    const asked: string[] = [];
    const markets = async (q: { date?: string; state?: string }) => {
      asked.push([q.date, q.state].filter(Boolean).join(" ") || "all");
      const data = list
        .filter((m) => (!q.date || m.date === q.date) && (!q.state || m.state === q.state))
        .sort((x, y) => y.date.localeCompare(x.date));
      return { data, nextCursor: null, meta: {} };
    };
    return { api: { markets } as unknown as Pick<ApiClient, "markets">, asked };
  };
  const day = (m: ApiMarket) => withDate(m, today);

  test("the earliest day that still trades, whole: a market that ended keeps its row", async () => {
    const list = [ended(day(a)), day(b), withDate(c, next)];
    const { api, asked } = apiOf(list);
    expect(await loadDay(api, null)).toEqual(list.slice(0, 2));
    expect(asked).toEqual(["TRADING", today]);
  });
  test("a reload asks for the day on screen alone while a market of it trades", async () => {
    const { api, asked } = apiOf([ended(day(a)), day(b)]);
    expect((await loadDay(api, today)).map((m) => m.state)).toEqual(["RESOLVED", "TRADING"]);
    expect(asked).toEqual([today]);
  });
  test("once every market of the day ended: the next day that trades, else the day itself", async () => {
    const over = [ended(day(a)), ended(day(b))];
    expect(await loadDay(apiOf([...over, withDate(c, next)]).api, today)).toEqual([
      withDate(c, next),
    ]);
    expect(await loadDay(apiOf(over).api, today)).toEqual(over);
    expect(await loadDay(apiOf(over).api, null)).toEqual(over);
    expect(await loadDay(apiOf([]).api, null)).toEqual([]);
  });
  test("a day the link names is shown whatever its state; one without markets falls back", async () => {
    const list = [ended(day(a)), withDate(b, next)];
    const { api, asked } = apiOf(list);
    expect(await loadDay(api, null, today)).toEqual(list.slice(0, 1));
    expect(asked).toEqual([today]);
    expect(await loadDay(api, null, "2027-01-04")).toEqual(list.slice(1));
  });
  test("laterDay: the next open day after one whose trading has ended, never that day itself", async () => {
    const late = { ...withDate(c, next), haltTs: a.haltTs + 86_400 };
    expect(await laterDay(apiOf([day(a), day(b)]).api, today, a.haltTs)).toBeNull();
    expect(await laterDay(apiOf([day(a), late]).api, today, a.haltTs)).toEqual({
      date: next,
      tickers: [late.ticker],
    });
    // Its own trading has ended too: nothing to go to.
    expect(await laterDay(apiOf([day(a), late]).api, today, late.haltTs)).toBeNull();
  });
});

describe("rail", () => {
  test("tickers in the known order, unknown ones last", () => {
    const extra = { ...first, ticker: "ZZZ" };
    expect(railTickers([extra, ...LIST], ["TSLA", "NVDA"])).toEqual(["TSLA", "NVDA", "ZZZ"]);
  });
  test("reference prices: +1.5% Yes, Range middle bucket", () => {
    const strike = referenceMarket(LIST, "NVDA", "Strike") as ApiMarket;
    expect(strike.address).toBe("0x9277f2e1AF9643D959bdB6a411d1AbcDef18DC74");
    expect(referencePrice(strike)).toBe(BigInt(strike.lastPricesWad[1] as string));
    const range = referenceMarket(LIST, "NVDA", "Range") as ApiMarket;
    expect(referencePrice(range)).toBe(
      BigInt(range.lastPricesWad[Math.floor(range.outcomes / 2)] as string),
    );
    expect(referenceMarket(LIST, "AAPL", "Strike")).toBeNull();
  });
  test("default outcome", () => {
    expect(defaultOutcome("RANGE", 5)).toBe(2);
    expect(defaultOutcome("RANGE", 3)).toBe(1);
    expect(defaultOutcome("ABOVE", 2)).toBe(1);
  });
});

describe("chart data", () => {
  test("history windows", () => {
    const m = { createdTs: 1_000, haltTs: 50_000 };
    expect(historyQuery("1H", 10_000, m)).toEqual({ interval: "1m", from: 6_400 });
    expect(historyQuery("3H", 20_000, m)).toEqual({ interval: "1m", from: 9_200 });
    expect(historyQuery("3H", 2_000, m)).toEqual({ interval: "1m", from: 1_000 });
    // From the listing: the trades all come before the session opens.
    expect(historyQuery("All", 20_000, m)).toEqual({ interval: "5m", from: 1_000 });
    expect(historyQuery("1H", null, m)).toEqual({ interval: "1m", from: 1_000 });
    // Hours after the end of trading the last hour is still the last hour of trading.
    expect(historyQuery("1H", 70_000, m)).toEqual({ interval: "1m", from: 46_400 });
    expect([chartEnd(null, 50), chartEnd(40, 50), chartEnd(60, 50)]).toEqual([null, 40, 50]);
  });
  test("points for one outcome, oldest first, live point appended", () => {
    const h: History["points"] = [
      {
        ts: 20,
        block: 2,
        tx: "0x01",
        logIndex: 0,
        pricesWad: ["250000000000000000", "750000000000000000"],
      },
      {
        ts: 10,
        block: 1,
        tx: "0x02",
        logIndex: 0,
        pricesWad: ["500000000000000000", "500000000000000000"],
      },
    ];
    const pts = toPoints(h, 1);
    expect(pts).toEqual([
      { ts: 10, value: 0.5 },
      { ts: 20, value: 0.75 },
    ]);
    expect(toPoints(h, 2)).toEqual([]);
    expect(withLive(pts, { ts: 30, value: 0.8 })).toHaveLength(3);
    expect(withLive(pts, { ts: 20, value: 0.8 })).toBe(pts);
    expect(withLive([], { ts: 30, value: 0.8 })).toEqual([]);
  });
  test("bucketed history uses each bucket's close; a missing outcome is skipped", () => {
    const w = (x: string) => `${x}00000000000000000`;
    const h: History["points"] = [
      {
        ts: 120,
        open: [w("4"), w("6")],
        high: [w("5"), w("6")],
        low: [w("4"), w("5")],
        close: [w("3"), null],
      },
      {
        ts: 60,
        open: [w("5"), w("5")],
        high: [w("5"), w("5")],
        low: [w("5"), w("5")],
        close: [w("4"), w("6")],
      },
    ];
    expect(toPoints(h, 0)).toEqual([
      { ts: 60, value: 0.4 },
      { ts: 120, value: 0.3 },
    ]);
    expect(toPoints(h, 1)).toEqual([{ ts: 60, value: 0.6 }]);
  });
  describe("the stream's trades in the history", () => {
    const wad = (x: number) => `${x}0000000000000000`;
    const trade = (ts: number, yes: number) => ({ ts, pricesWad: [wad(100 - yes), wad(yes)] });
    const bar = (ts: number, yes: number): HistoryBucket => {
      const p = [wad(100 - yes), wad(yes)];
      return { ts, open: p, high: p, low: p, close: p };
    };
    test("a trade takes the place of its bar's close; the next bar is a new point", () => {
      let bars = addToBars([], trade(600, 50), "5m", 1);
      bars = addToBars(bars, trade(899, 55), "5m", 2);
      bars = addToBars(bars, trade(900, 60), "5m", 3);
      expect(bars.map((b) => [b.ts, b.n])).toEqual([
        [600, 2],
        [900, 3],
      ]);
      expect(historyPoints([bar(300, 40), bar(600, 45)], bars, 1)).toEqual([
        { ts: 300, value: 0.4 },
        { ts: 600, value: 0.55 },
        { ts: 900, value: 0.6 },
      ]);
      expect(addToBars([], trade(119, 50), "1m", 1)[0]?.ts).toBe(60);
      // A trade older than the last bar changes nothing.
      expect(addToBars(bars, trade(650, 10), "5m", 4)).toBe(bars);
    });
    test("a thousand trades in one bar are one entry", () => {
      let bars: LiveBar[] = [];
      for (let i = 0; i < 1_000; i++) bars = addToBars(bars, trade(600 + (i % 300), 50), "5m", i);
      expect(bars).toHaveLength(1);
    });
    test("the first trade of a market draws without a reload", () => {
      expect(historyPoints([], addToBars([], trade(601, 52), "1m", 1), 1)).toEqual([
        { ts: 600, value: 0.52 },
      ]);
    });
    test("a new history replaces the bars it holds, not a later trade nor a bar past its end", () => {
      const bars = [
        { ...trade(300, 41), n: 1 },
        { ...trade(600, 52), n: 5 },
        { ...trade(900, 60), n: 6 },
      ];
      const read = [bar(300, 40), bar(600, 50)];
      expect(barsAfter(bars, read, 4).map((b) => b.ts)).toEqual([600, 900]);
      // The API has not indexed the last bar yet: the trade stays on the chart.
      expect(barsAfter(bars, read, 6).map((b) => b.ts)).toEqual([900]);
      expect(barsAfter(bars, [...read, bar(900, 60)], 6)).toEqual([]);
    });
  });
  test("a trade point with a hole (null) for an outcome is skipped for that outcome", () => {
    const h: History["points"] = [
      { ts: 10, block: 1, tx: "0x01", logIndex: 0, pricesWad: [null, "500000000000000000"] },
      { ts: 20, block: 2, tx: "0x02", logIndex: 0, pricesWad: ["250000000000000000", null] },
    ];
    expect(toPoints(h, 0)).toEqual([{ ts: 20, value: 0.25 }]);
    expect(toPoints(h, 1)).toEqual([{ ts: 10, value: 0.5 }]);
  });
});

describe("live market", () => {
  const detail: ApiMarketDetail = {
    ...first,
    volume: "99",
    live: { block: 50, state: "RESOLVED", pricesWad: ["1", "2"] },
  };
  test("markets.get's head prices and state replace the list row's", () => {
    const m = liveMarket(first, detail, {});
    expect(m.lastPricesWad).toEqual(["1", "2"]);
    expect(m.state).toBe("RESOLVED");
    expect(m.volume).toBe("99");
    expect("live" in m).toBe(false);
    expect(liveMarket(first, null, {})).toEqual(first);
  });
  test("the stream's prices and final state come last", () => {
    const m = liveMarket(first, detail, {
      pricesWad: ["3", "4"],
      state: "VOIDED",
      winner: null,
      voidReason: "TIE_ZONE",
    });
    expect(m.lastPricesWad).toEqual(["3", "4"]);
    expect(m.state).toBe("VOIDED");
    expect(m.voidReason).toBe("TIE_ZONE");
  });
  test("a row that is final outdates the detail read while the market traded", () => {
    // The desk refetches the list when a market ends; markets.get was read when the page opened.
    const opened: ApiMarketDetail = {
      ...first,
      volume: "50",
      live: { block: 40, state: "TRADING", pricesWad: ["1", "2"] },
    };
    const resolved: ApiMarket = {
      ...first,
      state: "RESOLVED",
      winner: 1,
      settlePrice8: "19014725000",
      volume: "99",
      lastPricesWad: ["3", "4"],
    };
    const m = liveMarket(resolved, opened, { state: "RESOLVED", winner: 1, voidReason: null });
    expect(m).toEqual(resolved);
    expect(settlementPriceText(m)).toBe("$190.15");
    const voided: ApiMarket = {
      ...first,
      state: "VOIDED",
      voidReason: "TIE_ZONE",
      voidPricesWad: ["400", "600"],
    };
    expect(liveMarket(voided, opened, {})).toEqual(voided);
    // The other way round (a reload of the detail alone) the detail is the newer read.
    expect(liveMarket(first, { ...resolved, live: detail.live }, {}).settlePrice8).toBe(
      "19014725000",
    );
  });
  test("the Settlement tab's price: the price, none for a voided market, or pending", () => {
    const row = (state: ApiMarket["state"], settlePrice8: string | null) =>
      settlementPriceText({ state, settlePrice8 });
    expect(row("RESOLVED", "19014725000")).toBe("$190.15");
    expect(row("VOIDED", null)).toBe("None: the market voided");
    expect(row("TRADING", null)).toBe("Pending");
  });
  test("priceAfter reads the quoted outcome from the off-chain array", () => {
    expect(priceAfter({ outcome: 1, priceAfterWad: ["576", "424"] })).toBe(424n);
    expect(priceAfter({ outcome: 2, priceAfterWad: ["576", "424"] })).toBeNull();
  });
  test("positionMark: latest price while trading, 1 or 0 once resolved, void price once voided", () => {
    const W = 10n ** 18n;
    const base = { winner: null, voidPricesWad: [], lastPricesWad: ["300", "700"] };
    expect(positionMark({ ...base, state: "TRADING" }, 1)).toEqual({ wad: 700n, estimate: true });
    expect(positionMark({ ...base, state: "RESOLVED", winner: 1 }, 1)).toEqual({
      wad: W,
      estimate: false,
    });
    expect(positionMark({ ...base, state: "RESOLVED", winner: 1 }, 0)).toEqual({
      wad: 0n,
      estimate: false,
    });
    expect(positionMark({ ...base, state: "RESOLVED" }, 0)).toBeNull();
    expect(positionMark({ ...base, state: "VOIDED", voidPricesWad: ["400", "600"] }, 0)).toEqual({
      wad: 400n,
      estimate: false,
    });
    expect(positionMark({ ...base, state: "TRADING" }, 5)).toBeNull();
  });
});

describe("ticketReason", () => {
  const ok: ReasonInput = {
    side: "buy",
    walletReady: true,
    contracts: "ready",
    market: "ok",
    geoBuy: null,
    state: "TRADING",
    blockTs: 100,
    haltTs: 200,
    shares: 100_000_000n,
    largest: 500_000_000n,
    quoteError: null,
    held: null,
  };
  test("no reason when everything is in order", () => {
    expect(ticketReason(ok)).toBeNull();
    expect(ticketReason({ ...ok, side: "sell", held: 100_000_000n })).toBeNull();
  });
  test("the chain's word about the market: a difference blocks both sides, no answer only buying", () => {
    const sell: ReasonInput = { ...ok, side: "sell", held: 100_000_000n };
    expect(ticketReason({ ...ok, market: "differs", walletReady: false })).toBe(DIFFERS);
    expect(ticketReason({ ...sell, market: "differs" })).toBe(DIFFERS);
    expect(ticketReason({ ...ok, market: "unread" })).toBe(UNREAD);
    expect(ticketReason({ ...ok, market: "loading" })).toBe(CHECKING);
    for (const market of ["unread", "loading"] as const)
      expect(ticketReason({ ...sell, market })).toBeNull();
  });
  test("an API that asks for patience is no reason: the ticket keeps its quote", () => {
    const late = new ApiError("RATE_LIMITED", 429, "Too many requests");
    expect(ticketReason({ ...ok, quoteError: late })).toBeNull();
    expect(isLate(late)).toBe(true);
    expect(isLate(new ApiError("NETWORK", 0, ""))).toBe(false);
    expect(quoteNote({ block: 7 }, false)).toBe("Quote at block 7");
    expect(quoteNote({ block: 7 }, true)).toBe(
      "Quote at block 7, a little old. A new one is on its way.",
    );
    expect(quoteNote(null, true)).toBe("The quote is late. It is on its way.");
    expect(quoteNote(null, false)).toBe("Fetching a quote…");
  });
  test("the review's limit comes from the ticket's quote, whatever a newer one says", () => {
    const r = { quote: { total: "10000000" }, slippageBps: 50 };
    expect(reviewLimit("buy", r)).toBe(10_050_000n);
    expect(reviewLimit("sell", r)).toBe(9_950_000n);
    expect(pastLimit("buy", 10_050_000n, 10_050_000n)).toBe(false);
    expect(pastLimit("buy", 10_050_001n, 10_050_000n)).toBe(true);
    expect(pastLimit("sell", 9_950_000n, 9_950_000n)).toBe(false);
    expect(pastLimit("sell", 9_949_999n, 9_950_000n)).toBe(true);
  });
  test("an order that the market cannot take names the largest one, before any quote", () => {
    const small = { ...ok, shares: 30_000_000n, largest: 29_200_000n };
    const text =
      "This market takes at most 29.2 shares in one order. A larger one would push a price under 0.1¢.";
    expect(ticketReason(small)).toBe(text);
    expect(ticketReason({ ...small, shares: 29_200_000n })).toBeNull();
    expect(ticketReason({ ...small, side: "sell", held: 40_000_000n })).toBe(text);
    // Who holds less hears that.
    expect(ticketReason({ ...small, side: "sell", held: 2_000_000n })).toContain(
      "You hold 2 shares",
    );
  });
  test("each reason in order", () => {
    // Every condition fails at once; peel them off one at a time.
    let i: ReasonInput = {
      ...ok,
      walletReady: false,
      contracts: "error",
      geoBuy: REGION_BUY,
      state: "VOIDED",
      blockTs: 300,
      shares: null,
      quoteError: new ApiError("NETWORK", 0, ""),
    };
    expect(ticketReason(i)).toBe(NETWORK);
    i = { ...i, walletReady: true };
    expect(ticketReason(i)).toBe(CONTRACTS_ERROR);
    expect(ticketReason({ ...i, contracts: "loading" })).toBe(CONTRACTS_LOADING);
    i = { ...i, contracts: "ready" };
    expect(ticketReason(i)).toBe(REGION_BUY);
    expect(ticketReason({ ...i, geoBuy: NO_COUNTRY_BUY })).toBe(NO_COUNTRY_BUY);
    expect(ticketReason({ ...i, side: "sell" })).toBe(NOT_TRADING); // geo never blocks a sell
    i = { ...i, geoBuy: null };
    expect(ticketReason(i)).toBe(NOT_TRADING);
    i = { ...i, state: "TRADING" };
    expect(ticketReason(i)).toBe(HALTED);
    expect(ticketReason({ ...i, blockTs: 200 })).toBe(HALTED);
    i = { ...i, blockTs: null };
    expect(ticketReason(i)).toBe(BAD_SHARES);
    i = { ...i, shares: 5_000_000n };
    expect(ticketReason(i)).toBe("The Closari API could not be reached.");
    i = { ...i, quoteError: null, side: "sell" };
    expect(ticketReason(i)).toBe(POSITIONS_LOADING);
    expect(ticketReason({ ...i, held: 4_500_000n })).toBe("You hold 4.5 shares of this outcome.");
    expect(ticketReason({ ...i, held: 5_000_000n })).toBeNull();
  });
  test("the halt check reads the API's block time until the chain's first read arrives", () => {
    const halted = new ApiError("MARKET_HALTED", 409, "", { market: "0x01", haltTs: 250 });
    expect(apiBlockTs({ error: halted })).toBe(250);
    expect(apiBlockTs({ quote: { blockTs: 180 } })).toBe(180);
    expect(apiBlockTs({ error: new ApiError("MARKET_HALTED", 409, "") })).toBeNull();
    expect(
      apiBlockTs({ error: new ApiError("RATE_LIMITED", 429, "", { haltTs: 250 }) }),
    ).toBeNull();
    expect(apiBlockTs({ error: new Error("x") })).toBeNull();
    expect(laterTs(null, 5)).toBe(5);
    expect(laterTs(7, null)).toBe(7);
    expect(laterTs(7, 5)).toBe(7);
    expect(laterTs(5, 7)).toBe(7);
    expect(ticketClock(null, null)).toBeNull();
    expect(ticketClock(null, 250)).toBe(250);
    expect(ticketClock(240, 250)).toBe(240);
    // No chain read yet: the API's halt answer alone reports the halt, before the share count is checked.
    const base = { ...ok, shares: null, haltTs: 250 };
    expect(ticketReason({ ...base, blockTs: ticketClock(null, null) })).toBe(BAD_SHARES);
    expect(
      ticketReason({ ...base, blockTs: ticketClock(null, apiBlockTs({ error: halted })) }),
    ).toBe(HALTED);
  });
});

describe("numbers", () => {
  test("fee share of gross", () => {
    expect(feeShare(418_000n, 41_800_000n)).toBe("1.00%");
    expect(feeShare(1n, 3n)).toBe("33.33%");
    expect(feeShare(5n, 1_000n)).toBe("0.50%");
    expect(feeShare(0n, 0n)).toBe("0.00%");
  });
  test("mark value, b, trade cash", () => {
    expect(markValue(100_000_000n, 580_000_000_000_000_000n)).toBe(58_000_000n);
    expect(bAsShares("50000000000000000000")).toBe("50");
    expect(tradeCash({ side: "BUY", gross: "41800000", fee: "418000" })).toBe("−42.22 USDC");
    expect(tradeCash({ side: "SELL", gross: "41200000", fee: "418000" })).toBe("+40.78 USDC");
  });
});

describe("trades", () => {
  test("merge: newest first, deduplicated, limited", () => {
    const newest = { ...(TRADES[0] as ApiTrade), block: 9_999, logIndex: 0, tx: "0xabc" as const };
    const merged = mergeTrades([newest, TRADES[0] as ApiTrade], TRADES, 3);
    expect(merged).toHaveLength(3);
    expect(merged[0]).toBe(newest);
    expect(merged[1]?.tx).toBe((TRADES[0] as ApiTrade).tx);
    expect(new Set(mergeTrades(TRADES, TRADES).map((t) => t.tx)).size).toBe(TRADES.length);
  });
});

describe("stateBadge", () => {
  const v = {
    state: "TRADING" as const,
    winner: null,
    voidReason: null,
    haltTs: 200,
    labels: ["No", "Yes"],
  };
  test("trading ended, resolved, voided", () => {
    expect(stateBadge(v, 100)).toBeNull();
    expect(stateBadge(v, null)).toBeNull();
    expect(stateBadge(v, 200)).toBe("Trading ended");
    expect(stateBadge({ ...v, state: "RESOLVED", winner: 1 }, 300)).toBe("Resolved: Yes");
    expect(stateBadge({ ...v, state: "VOIDED", voidReason: "ORACLE_STALE" }, 300)).toBe(
      "Voided: ORACLE_STALE",
    );
  });

  test("settlementHeading: a market waits for the close, then for the result", () => {
    const m = { ...v, closeTs: 800 };
    expect(settlementHeading(m, null)).toBe("Trading");
    expect(settlementHeading(m, 199)).toBe("Trading");
    expect(settlementHeading(m, 200)).toBe("Trading ended, waiting for the close");
    expect(settlementHeading(m, 799)).toBe("Trading ended, waiting for the close");
    expect(settlementHeading(m, 800)).toBe("Closed, waiting for the result");
    expect(settlementHeading(m, 1_100)).toBe("Closed, waiting for the result");
    expect(settlementHeading({ ...m, state: "RESOLVED", winner: 0 }, 1_200)).toBe("Resolved: No");
  });
});

describe("slippage storage", () => {
  const store = (v: string | null) => ({ getItem: () => v });
  test("reads, clamps and falls back to 50", () => {
    expect(readSlippage(store(null))).toBe(50);
    expect(readSlippage(store(""))).toBe(50);
    expect(readSlippage(store("abc"))).toBe(50);
    expect(readSlippage(store("5"))).toBe(10);
    expect(readSlippage(store("900"))).toBe(500);
    expect(readSlippage(store("120.6"))).toBe(121);
    expect(readSlippage(null)).toBe(50);
    expect(
      readSlippage({
        getItem: () => {
          throw new Error("denied");
        },
      }),
    ).toBe(50);
  });
  test("input is clamped to an integer", () => {
    expect(slippageFromInput("")).toBe(50);
    expect(slippageFromInput("0")).toBe(10);
    expect(slippageFromInput("75.4")).toBe(75);
    expect(slippageFromInput("1e9")).toBe(500);
    expect(Number.isInteger(slippageFromInput("33.3"))).toBe(true);
  });
  test("saves the clamped value under the key", () => {
    const saved: Record<string, string> = {};
    saveSlippage(
      {
        setItem: (k, v) => {
          saved[k] = v;
        },
      },
      9_000,
    );
    expect(saved[SLIPPAGE_KEY]).toBe("500");
    expect(() =>
      saveSlippage(
        {
          setItem: () => {
            throw new Error("full");
          },
        },
        50,
      ),
    ).not.toThrow();
  });
});

describe("refusals and errors", () => {
  test("relay refusal sentences", () => {
    expect(refusalText("UNCONFIRMED")).toBe(UNCONFIRMED_TEXT);
    expect(refusalText("NOT_FILLED")).toBe(NOT_FILLED_TEXT);
    expect(refusalText("CHAIN_TIME_LATE")).toBe(
      "The chain's clock is behind real time. Trading here and signed orders wait until it has caught up.",
    );
    expect(refusalText("RELAY_FEE_CAP")).toBe(
      "Network fees are above the relay's limit right now. Try again later, or send from your wallet.",
    );
    expect(refusalText("GEO_BLOCKED", { reason: "noCountry" })).toBe(NO_COUNTRY_BUY);
    // The day's number of orders, and five failed ones in a row.
    for (const details of [{ perDay: 20 }, { revertsInARow: 5 }, undefined])
      expect(refusalText("RELAY_ACCOUNT_CAP", details)).toBe(
        "Gas-free orders are off for this account until midnight UTC. Send from your wallet instead.",
      );
    expect(refusalText("RELAY_CONNECTION_CAP")).toBe(
      "This internet connection has no gas-free orders left today. Send from your wallet instead.",
    );
    expect(refusalText("RELAY_ORDER_TOO_SMALL")).toBe(
      "This order is too small to be gas-free. Make it larger, or send from your wallet.",
    );
    expect(refusalText("RELAY_ORDER_TOO_SMALL", { gross: "100000", minGross: "250000" })).toBe(
      "This order is too small to be gas-free: the least is 0.25 USDC. Make it larger, or send from your wallet.",
    );
    expect(refusalText("BODY_TOO_LARGE")).toBe("The request is too large.");
    expect(refusalText("UNKNOWN")).toBe("The request could not be completed.");
  });
  test("signed order window is chain time, strictly before the deadline", () => {
    expect(signedOrderOpen(99, 100n)).toBe(true);
    expect(signedOrderOpen(100, 100n)).toBe(false);
    expect(signedOrderOpen(null, 100n)).toBe(false);
  });
  test("guard errors: API mismatches get the fixed sentence, flow checks their own", () => {
    const api = new GuardError(
      "eip3009.value",
      "Refused: the order from the API failed the x check.",
    );
    expect(guardText(api)).toBe(
      "The order did not match the API's data (check: eip3009.value). Nothing was signed or sent.",
    );
    expect(guardText(new GuardError("typed.present", "The order has nothing to sign."))).toContain(
      "(check: typed.present)",
    );
    const bound = new GuardError("quote.bound", "The on-chain price moved past your limit.");
    expect(guardText(bound)).toBe("The on-chain price moved past your limit.");
  });
  test("an order under the relayer's least goes from the wallet", () => {
    const relay = { minGross: "1000000" };
    expect(tooSmallToRelay("999999", relay)).toBe(1_000_000n);
    expect(tooSmallToRelay("1000000", relay)).toBeNull();
    expect(tooSmallToRelay("1", undefined)).toBeNull();
    expect(tooSmallToRelay("1", {})).toBeNull();
  });
  test("a size that the API refuses in the quote names the largest one", () => {
    const refused = (details: Record<string, unknown>) =>
      flowErrorText(new ApiError("SIMULATION_REVERTED", 422, "", details));
    expect(refused({ error: "PriceOutOfBounds", maxShares: "29912345" })).toBe(
      "This market takes at most 29.91 shares in one order. A larger one would push a price under 0.1¢.",
    );
    for (const maxShares of [undefined, "x", 5])
      expect(refused({ error: "PriceOutOfBounds", maxShares })).toContain("Enter fewer shares.");
  });
  test("what a tie pays the buyer, and that it is less when more was paid", () => {
    const wad = (cents: number) => BigInt(cents) * 10n ** 16n;
    const at = (average: number) =>
      tieText({ shares: 2_000_000n, averageWad: wad(average), openingWad: wad(50) });
    expect(at(45)).toBe(
      "If it is a tie, you get about 0.50 USDC a share, 1.00 USDC for this order, and the fee back.",
    );
    expect(at(80)).toBe(
      "If it is a tie, you get about 0.50 USDC a share, 1.00 USDC for this order, and the fee back. That is less than the 0.80 USDC a share that you pay.",
    );
  });
  test("flow errors", () => {
    expect(flowErrorText(new TxError("cancelled", null, "whatever"))).toBe(
      "Cancelled in the wallet",
    );
    expect(
      flowErrorText(new TxError("revert", "Halted", "Trading has ended for this market.")),
    ).toBe("Trading has ended for this market.");
    expect(flowErrorText(new ApiError("GEO_BLOCKED", 451, ""))).toBe(REGION_BUY);
    const reason = (r: string) => new ApiError("GEO_BLOCKED", 451, "", { reason: r });
    expect(flowErrorText(reason("country"))).toBe(REGION_BUY);
    expect(flowErrorText(reason("noCountry"))).toBe(NO_COUNTRY_BUY);
    expect(flowErrorText(new Error("x"))).toBe("The request could not be completed.");
  });
});

describe("after an error", () => {
  const signed: SignedBuy = {
    mode: "eip3009",
    intent: {
      market: "0x9277f2e1AF9643D959bdB6a411d1AbcDef18DC74",
      owner: "0xC31eEA48ebC77D47E9DA426E3607C615e66C814b",
      outcome: 1,
      shares: 100_000_000n,
      maxTotal: 42_430_000n,
      deadline: 1_000n,
      builder: "0x0000000000000000000000000000000000000000",
      salt: `0x${"00".repeat(32)}`,
    },
    intentId: `0x${"11".repeat(32)}`,
    signature: "0x00",
    deadline: 1_000n,
    permit: null,
  };
  const hash = `0x${"22".repeat(32)}` as const;
  test("a broadcast with an unknown outcome is never offered again", () => {
    const a = afterError(new TxError("network", null, "x", hash));
    expect(a).toEqual({ kind: "unknown", hash });
  });
  test("a relay refusal goes to the signed-order check", () => {
    const r = new RelayRefused(signed, "UNCONFIRMED", hash);
    const a = afterError(r);
    expect(a.kind).toBe("signed");
    if (a.kind === "signed") expect(a.refusal).toBe(r);
  });
  test("nothing broadcast: retry allowed", () => {
    expect(afterError(new TxError("cancelled", null, "x"))).toEqual({
      kind: "retry",
      text: "Cancelled in the wallet",
      requote: false,
    });
    expect(
      afterError(new TxError("revert", "Halted", "Trading has ended for this market.")).kind,
    ).toBe("retry");
    const g = afterError(
      new GuardError("quote.bound", "The on-chain price moved past your limit."),
    );
    expect(g).toEqual({
      kind: "retry",
      text: "The on-chain price moved past your limit.",
      requote: true,
    });
    expect(afterError(new GuardError("eip3009.to", "Refused: x")).kind).toBe("retry");
  });
});

describe("signedNext", () => {
  const base = intentFixture.data as IntentStatus;
  const relay = base.relay as NonNullable<IntentStatus["relay"]>;
  const st = (
    over: Partial<IntentStatus>,
    rel: Partial<typeof relay> | null = {},
  ): IntentStatus => ({
    ...base,
    ...over,
    relay: rel === null ? null : { ...relay, ...rel },
  });
  const input = (over: Partial<SignedInput>): SignedInput => ({
    source: "relay",
    code: "UNCONFIRMED",
    status: st({}),
    apiFailed: false,
    timedOut: false,
    blockTs: 500,
    deadline: 1_000n,
    proof: "pending",
    ...over,
  });
  test("before the first answer, and when the API cannot be read", () => {
    expect(signedNext(input({ status: null }))).toBe("checking");
    expect(signedNext(input({ status: null, apiFailed: true }))).toBe("unknown");
  });
  test("relay sent: wait, never resend", () => {
    expect(signedNext(input({}))).toBe("waiting");
    expect(signedPolls("waiting")).toBe(true);
  });
  test("relay mined: filled only once the fill is proven on chain (B7, §6.4)", () => {
    const mined = st({ executed: true }, { status: "mined" });
    // The API's word alone is not enough: wait for the site's own receipt check.
    expect(signedNext(input({ status: mined }))).toBe("waiting");
    expect(signedNext(input({ status: st({}, { status: "mined" }) }))).toBe("waiting");
    expect(signedNext(input({ status: mined, proof: "proven" }))).toBe("filled");
    // A failed proof is never offered again and never shown as filled.
    expect(signedNext(input({ status: mined, proof: "failed" }))).toBe("unknown");
    expect(
      signedNext(input({ status: st({ executed: false }, { status: "mined" }), proof: "failed" })),
    ).toBe("unknown");
    // Still unproven when the polling budget is spent: unknown, no resend.
    expect(signedNext(input({ status: mined, timedOut: true }))).toBe("unknown");
    // A proof that lands after the budget still shows the fill.
    expect(signedNext(input({ status: mined, timedOut: true, proof: "proven" }))).toBe("filled");
  });
  test("relay mined without a transaction hash cannot be proven: unknown", () => {
    expect(signedNext(input({ status: st({}, { status: "mined", txHash: null }) }))).toBe(
      "unknown",
    );
  });
  test("fillToProve names the relay's hash only for a mined relay order", () => {
    const hash = relay.txHash as `0x${string}`;
    expect(fillToProve(input({ status: st({}, { status: "mined" }) }))).toBe(hash);
    expect(fillToProve(input({ status: st({}, { status: "sent" }) }))).toBeNull();
    expect(
      fillToProve(input({ status: st({}, { status: "mined" }), code: "NOT_FILLED" })),
    ).toBeNull();
    expect(
      fillToProve(input({ status: st({}, { status: "mined" }), source: "wallet" })),
    ).toBeNull();
    expect(fillToProve(input({ status: st({}, { status: "mined", txHash: null }) }))).toBeNull();
    expect(fillToProve(input({ status: null }))).toBeNull();
  });
  test("mined without the fill (checked on chain): new quote only", () => {
    expect(signedNext(input({ code: "NOT_FILLED", status: st({}, { status: "mined" }) }))).toBe(
      "reverted",
    );
  });
  test("superseded or executed: used, no resend", () => {
    expect(signedNext(input({ status: st({}, { status: "superseded" }) }))).toBe("used");
    expect(signedNext(input({ status: st({ executed: true }, { status: "dropped" }) }))).toBe(
      "used",
    );
    expect(signedNext(input({ status: st({ executed: true }, null) }))).toBe("used");
  });
  test("dropped: offer only when executed is false, not when unknown (null)", () => {
    expect(signedNext(input({ status: st({ executed: null }, { status: "dropped" }) }))).toBe(
      "unknown",
    );
    expect(signedNext(input({ code: "RELAY_FEE_CAP", status: st({ executed: null }, null) }))).toBe(
      "unknown",
    );
  });
  test("after the polling budget, undecided states become unknown", () => {
    expect(signedNext(input({ timedOut: true }))).toBe("unknown"); // was waiting
    expect(signedNext(input({ status: null, timedOut: true }))).toBe("unknown"); // was checking
    expect(signedNext(input({ status: st({}, { status: "dropped" }), timedOut: true }))).toBe(
      "offer",
    );
  });
  test("dropped: offer while before the deadline (chain time), else expired", () => {
    expect(signedNext(input({ status: st({}, { status: "dropped" }) }))).toBe("offer");
    expect(signedNext(input({ status: st({}, { status: "dropped" }), blockTs: 1_000 }))).toBe(
      "expired",
    );
    expect(signedNext(input({ status: st({}, { status: "dropped" }), blockTs: null }))).toBe(
      "unknown",
    );
  });
  test("reverted: never this intent again", () => {
    expect(signedNext(input({ status: st({}, { status: "reverted" }) }))).toBe("reverted");
    expect(signedPolls("reverted")).toBe(false);
  });
  test("no relay record", () => {
    // Not stored and no deadline: the relay decides; with no relay record either, unknown.
    expect(signedNext(input({ status: st({ stored: false, deadline: null }, null) }))).toBe(
      "unknown",
    );
    // An outright refusal (the relay never took it): offer.
    expect(signedNext(input({ code: "RELAY_FEE_CAP", status: st({}, null) }))).toBe("offer");
    // While the chain runs on time that is over, the site offers no way to send it.
    expect(signedNext(input({ code: "CHAIN_TIME_LATE", status: st({}, null) }))).toBe("late");
    expect(signedText("late")).toContain("once the chain has caught up");
    // A relay answer after which it may have submitted: unknown.
    expect(signedNext(input({ code: "TIMEOUT", status: st({}, null) }))).toBe("unknown");
    expect(signedNext(input({ code: "UNKNOWN", status: st({}, null) }))).toBe("unknown");
  });
  test("the user's own broadcast: wait for executed, never resend", () => {
    const w = { source: "wallet" as const, code: "" };
    expect(signedNext(input({ ...w, status: st({}, { status: "dropped" }) }))).toBe("unknown");
    expect(signedNext(input({ ...w, status: st({ executed: true }, { status: "dropped" }) }))).toBe(
      "used",
    );
    expect(signedNext(input({ ...w, status: st({}, { status: "mined" }) }))).toBe("unknown");
  });
  test("texts and hash", () => {
    expect(signedText("used")).toBe(USED_TEXT);
    expect(signedText("expired")).toBe("This signed order has expired. Review a new quote.");
    expect(signedHash("relay", st({}, null), hash2)).toBe(hash2);
    expect(signedHash("relay", st({}), null)).toBe(relay.txHash);
    // The user's own broadcast, never the relay's hash.
    expect(signedHash("wallet", st({}), hash2)).toBe(hash2);
  });
  test("intent answers count only for the intent asked about", () => {
    const id = base.intentId;
    const other = `0x${"44".repeat(32)}` as const;
    const mined = st({ executed: true }, { status: "mined" });
    // An answer left over from an earlier review is no answer for this one.
    expect(intentAnswer({ intentId: other, status: mined, failed: false }, id)).toEqual({
      status: null,
      apiFailed: false,
    });
    expect(intentAnswer({ intentId: other, status: null, failed: true }, id)).toEqual({
      status: null,
      apiFailed: false,
    });
    expect(intentAnswer(null, id)).toEqual({ status: null, apiFailed: false });
    // Case-insensitive match.
    const upper = id.toUpperCase().replace("0X", "0x") as `0x${string}`;
    expect(intentAnswer({ intentId: upper, status: mined, failed: false }, id).status).toBe(mined);
    // A payload naming another intent is ignored even under the right key.
    const wrong = { ...mined, intentId: other };
    expect(intentAnswer({ intentId: id, status: wrong, failed: false }, id).status).toBeNull();
    // So a stale "mined" cannot drive a new review to "filled".
    const a = intentAnswer({ intentId: other, status: mined, failed: false }, id);
    expect(signedNext(input({ ...a }))).toBe("checking");
  });
  test("range positions outside today's list are looked up", () => {
    const x = "0x00000000000000000000000000000000000000aa" as const;
    const pos = [
      { market: x, kind: "RANGE" as const, shares: "1000000" },
      { market: x, kind: "RANGE" as const, shares: "2000000" },
      { market: first.address, kind: "RANGE" as const, shares: "1000000" }, // listed today
      {
        market: "0x00000000000000000000000000000000000000bb" as const,
        kind: "ABOVE" as const,
        shares: "1",
      },
      {
        market: "0x00000000000000000000000000000000000000cc" as const,
        kind: "RANGE" as const,
        shares: "0",
      },
    ];
    expect(rangeLookups(pos, LIST)).toEqual([x]);
  });
  test("position labels by kind", () => {
    expect(positionLabel("ABOVE", 1)).toBe("Yes");
    expect(positionLabel("ABOVE", 0)).toBe("No");
    expect(positionLabel("RANGE", 2)).toBe("Bucket 3");
  });
});
const hash2 = `0x${"33".repeat(32)}` as const;

describe("relayPathText", () => {
  test("no gas from the user only when USDC signs with EIP-3009 (no approval)", () => {
    expect(relayPathText("eip3009")).toBe(
      "Signed order, sent by the Closari relayer: no gas from you",
    );
    for (const mode of ["permit2", "unknown", null] as const) {
      const t = relayPathText(mode);
      expect(t).toStartWith("Signed order, sent by the Closari relayer.");
      expect(t).not.toContain("no gas from you");
      expect(t).toContain("Permit2 approval");
    }
  });
});

describe("paths from API data", () => {
  test("ticker segments are encoded", () => {
    expect(terminalPath("A/B?x")).toBe("/terminal/a%2Fb%3Fx");
    expect(paperPath("NVDA")).toBe("/paper/nvda");
    expect(paperPath("a/../b")).toBe("/paper/a%2F..%2Fb");
  });
});
