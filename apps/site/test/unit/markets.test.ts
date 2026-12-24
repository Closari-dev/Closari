import { describe, expect, test } from "bun:test";
import { units } from "@closari/core";
import type { ApiMarket } from "../../src/live/api/types.ts";
import { LEVELS, levelOf, levelText, pickMarket, toMarketView } from "../../src/live/markets.ts";

const REF = 18_812_000_000n;
const MULT = "1000775000000000000";
let seq = 0;
function market(over: Partial<ApiMarket>): ApiMarket {
  seq += 1;
  return {
    address: `0x${seq.toString(16).padStart(40, "0")}`,
    token: "0x00000000000000000000000000000000000000aa",
    ticker: "NVDA",
    date: "2026-11-25",
    dayId: 1,
    slot: 0,
    kind: "ABOVE",
    outcomes: 2,
    edges8: ["19000000000"],
    multiplierSnapshot: MULT,
    edgesShareEquivalent8: [],
    shareEquivalentNote: "display only",
    priorWad: [],
    bWad: "1",
    budget: "1",
    baseFeeBps: 50,
    rampMaxBps: 0,
    state: "TRADING",
    lastPricesWad: ["600000000000000000", "400000000000000000"],
    trades: 0,
    createdTs: 900,
    volume: "0",
    openTs: 1000,
    closeTs: 2000,
    haltTs: 1900,
    winner: null,
    voidReason: null,
    voidPricesWad: [],
    settlePrice8: null,
    rule: { settlement: "s", outcome: "o", halt: "h", void: "v" },
    ...over,
  } as ApiMarket;
}
const pcts = [-500, -300, -150, 150, 300, 500]; // the factory's C13 strike template
const aboves = pcts.map((p) =>
  market({ edges8: [((REF * BigInt(10_000 + p)) / 10_000n).toString()] }),
);
const shuffled = [aboves[3], aboves[0], aboves[5], aboves[2], aboves[4], aboves[1]] as ApiMarket[];

describe("markets", () => {
  test("levelOf by ascending edge", () => {
    expect(LEVELS).toEqual(pcts);
    for (let i = 0; i < 6; i++)
      expect(levelOf(aboves[i] as ApiMarket, shuffled)).toBe(pcts[i] ?? null);
  });
  test("levelOf in a partial set reads the strike template slot", () => {
    const partial = [aboves[0], aboves[2], aboves[5]].map((m, i) => ({
      ...(m as ApiMarket),
      slot: [0, 2, 5][i] as number,
    }));
    expect(partial.map((m) => levelOf(m, partial))).toEqual([-500, -150, 500]);
    expect(levelOf({ ...(partial[0] as ApiMarket), slot: 9 }, partial)).toBeNull();
    expect(levelOf(market({ kind: "RANGE" }), [])).toBeNull();
  });
  test("the launch template: two strikes and a range", () => {
    const at = (p: number, slot: number) =>
      market({ slot, edges8: [((REF * BigInt(10_000 + p)) / 10_000n).toString()] });
    const [low, high] = [at(-150, 0), at(150, 1)];
    const range = market({ kind: "RANGE", outcomes: 3, slot: 2, edges8: ["1", "2"] });
    const day = [range, high, low];
    expect([low, high].map((m) => levelOf(m, day))).toEqual([-150, 150]);
    const q = { ticker: "NVDA", format: "Strike" as const, level: null, address: null };
    expect(pickMarket(day, q)).toBe(high);
    expect(pickMarket(day, { ...q, level: -150 })).toBe(low);
    // One strike was skipped at the listing: the range's slot still tells the template.
    expect(levelOf(low, [low, range])).toBe(-150);
    expect(levelOf(high, [high, range])).toBe(150);
    expect(pickMarket([low, range], q)).toBe(low);
    // A strike that a link names and the day does not have stays missing.
    expect(pickMarket(day, { ...q, level: 300 })).toBeNull();
  });
  describe("one market a stock: the strike at the listing's price, no range", () => {
    const one = (ticker: string, over: Partial<ApiMarket> = {}) =>
      market({
        ticker,
        address: `0x${ticker.charCodeAt(0).toString(16).padStart(40, "0")}`,
        slot: 0,
        ...over,
      });
    const day = [one("NVDA"), one("TSLA"), one("PLTR")];
    const q = { ticker: "TSLA", format: "Strike" as const, level: null, address: null };
    test("its level is 0", () => {
      expect(day.map((m) => levelOf(m, day))).toEqual([0, 0, 0]);
      expect(toMarketView(day[0] as ApiMarket, day).level).toBe(0);
      expect([levelText(0), levelText(150), levelText(-500)]).toEqual([
        "at the price of the listing",
        "+1.5%",
        "−5%",
      ]);
    });
    test("every link to the stock opens it, also one with a level or a format of another day", () => {
      const tsla = day[1] as ApiMarket;
      expect(pickMarket(day, q)).toBe(tsla);
      for (const level of [0, 150, -500]) expect(pickMarket(day, { ...q, level })).toBe(tsla);
      expect(pickMarket(day, { ...q, format: "Range" })).toBe(tsla);
      expect(pickMarket(day, { ...q, ticker: "SPY" })).toBeNull();
      expect(pickMarket(day, { ...q, address: `0x${"12".repeat(20)}` })).toBeNull();
    });
    test("beside a stock with more markets the larger template counts", () => {
      // NVDA's other strikes were skipped at the listing; TSLA has slots up to the range's.
      const range = market({
        ticker: "TSLA",
        kind: "RANGE",
        outcomes: 3,
        slot: 2,
        edges8: ["1", "2"],
      });
      expect(levelOf(day[0] as ApiMarket, [day[0] as ApiMarket, range])).toBe(-150);
      const sixth = one("TSLA", { slot: 5 });
      expect(levelOf(day[0] as ApiMarket, [day[0] as ApiMarket, sixth])).toBe(-500);
    });
  });
  test("a day without its +1.5% strike opens on the nearest one", () => {
    const partial = [0, 2, 5].map((i) => ({ ...(aboves[i] as ApiMarket), slot: i }));
    const q = { ticker: "NVDA", format: "Strike" as const, level: null, address: null };
    expect(pickMarket(partial, q)).toBe(partial[1] as ApiMarket);
  });
  test("ABOVE view", () => {
    const eq = units.shareEquivalent(19_000_000_000n, BigInt(MULT));
    const m = market({ edges8: ["19000000000"], edgesShareEquivalent8: [eq.toString()] });
    const v = toMarketView(m, [m]);
    expect(v.question).toBe("Will NVDA close above $190.00?");
    expect(v.labels).toEqual(["No", "Yes"]);
    expect(v.format).toBe("Strike");
    expect(v.strike8).toBe(19_000_000_000n);
    // The API's own equivalent for the strike, display only.
    expect(v.shareEquivalent8).toBe(eq);
    expect(toMarketView(market({}), []).shareEquivalent8).toBeNull();
  });
  test("RANGE view", () => {
    const m = market({
      kind: "RANGE",
      outcomes: 5,
      edges8: ["18436000000", "18718000000", "18906000000", "19188000000"],
    });
    const v = toMarketView(m, [m]);
    expect(v.labels).toEqual([
      "< $184.36",
      "$184.36 – $187.18",
      "$187.18 – $189.06",
      "$189.06 – $191.88",
      "≥ $191.88",
    ]);
    expect(v.question).toBe("Where will NVDA close?");
    expect(v.level).toBeNull();
    expect(v.strike8).toBeNull();
    // The API sends no reference price, so a Range market shows no single equivalent.
    expect(v.shareEquivalent8).toBeNull();
  });
  test("pickMarket", () => {
    const range = market({ kind: "RANGE", outcomes: 5, edges8: ["1", "2", "3", "4"] });
    const list = [...shuffled, range];
    const q = { ticker: "NVDA", format: "Strike" as const, level: 300, address: null };
    expect(pickMarket(list, q)).toBe(aboves[4] as ApiMarket);
    expect(pickMarket(list, { ...q, level: null })).toBe(aboves[3] as ApiMarket); // default +1.5%
    expect(pickMarket(list, { ...q, format: "Range", level: 300 })).toBe(range);
    expect(pickMarket(list, { ...q, address: range.address })).toBe(range);
    expect(pickMarket(list, { ...q, ticker: "ZZZ" })).toBeNull();
  });
});
