import { describe, expect, test } from "bun:test";
import { units } from "@closari/core";
import type { ApiMarket } from "../../src/live/api/types.ts";
import { LEVELS, levelOf, pickMarket, toMarketView } from "../../src/live/markets.ts";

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
    index: seq,
    kind: "ABOVE",
    n: 2,
    edges8: ["19000000000"],
    refPrice8: REF.toString(),
    multiplierSnapshot: MULT,
    shareEquivalents8: [],
    bWad: "1",
    budget: "1",
    baseFeeBps: 50,
    rampMaxBps: 0,
    state: "TRADING",
    pricesWad: ["600000000000000000", "400000000000000000"],
    lastTradeBlock: null,
    volume: "0",
    openTs: 1000,
    closeTs: 2000,
    haltTs: 1900,
    winner: null,
    voidReason: null,
    voidPricesWad: [],
    settlePrice8: null,
    rule: "rule",
    ...over,
  } as ApiMarket;
}
const pcts = [-500, -200, -100, 100, 200, 500];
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
  test("ABOVE view", () => {
    const m = market({ edges8: ["19000000000"] });
    const v = toMarketView(m, [m]);
    expect(v.question).toBe("Will NVDA close above $190.00?");
    expect(v.labels).toEqual(["Yes", "No"]);
    expect(v.format).toBe("Strike");
    expect(v.strike8).toBe(19_000_000_000n);
    expect(v.shareEquivalent8).toBe(units.shareEquivalent(19_000_000_000n, BigInt(MULT)));
    expect(v.shareEquivalent8).toBe((19_000_000_000n * 10n ** 18n) / BigInt(MULT));
  });
  test("RANGE view", () => {
    const m = market({
      kind: "RANGE",
      n: 5,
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
    expect(v.shareEquivalent8).toBe(units.shareEquivalent(REF, BigInt(MULT)));
  });
  test("UPDOWN view", () => {
    const m = market({ kind: "UPDOWN", edges8: [] });
    const v = toMarketView(m, [m]);
    expect(v.labels).toEqual(["Up", "Down"]);
    expect(v.question).toBe("Will NVDA close above its open?");
    expect(v.level).toBeNull();
    expect(v.format).toBe("Up/down");
  });
  test("pickMarket", () => {
    const range = market({ kind: "RANGE", n: 5, edges8: ["1", "2", "3", "4"] });
    const ud = market({ kind: "UPDOWN", edges8: [] });
    const list = [...shuffled, range, ud];
    const q = { ticker: "NVDA", format: "Strike" as const, level: 200, address: null };
    expect(pickMarket(list, q)).toBe(aboves[4] as ApiMarket);
    expect(pickMarket(list, { ...q, level: null })).toBe(aboves[3] as ApiMarket);
    expect(pickMarket(list, { ...q, format: "Range", level: 200 })).toBe(range);
    expect(pickMarket(list, { ...q, address: ud.address })).toBe(ud);
    expect(pickMarket(list, { ...q, ticker: "ZZZ" })).toBeNull();
  });
});
