// Outcome indexes follow the contract: SettlementOracle._settle resolves ABOVE to 1 when the close is above the
// strike, UPDOWN to 1 when the close is above the open, and RANGE to the number of edges below the close.
import { describe, expect, test } from "bun:test";
import { settlement } from "@closari/core";
import type { ApiMarket, Kind } from "../../src/live/api/types.ts";
import {
  buyInput,
  defaultOutcome,
  positionLabel,
  quoteRequest,
  referencePrice,
  sellInput,
} from "../../src/live/desk.ts";
import {
  displayOrder,
  outcomeButtons,
  outcomeLabels,
  outcomePicks,
  toMarketView,
} from "../../src/live/markets.ts";
import { outcomeLabel } from "../../src/live/portfolio.ts";
import { winnerLabel } from "../../src/live/proof.ts";

const NONE = settlement.VoidReason.NONE;
const close = (price8: bigint, conf8 = 1n) => ({ price8, conf8, dayVoid: NONE });
const STRIKE = 19_000_000_000n;
const RANGE_EDGES = [18_400_000_000n, 18_700_000_000n, 18_900_000_000n, 19_200_000_000n];

function market(over: Partial<ApiMarket>): ApiMarket {
  return {
    address: "0x00000000000000000000000000000000000000c1",
    token: "0x00000000000000000000000000000000000000aa",
    ticker: "NVDA",
    date: "2026-11-25",
    dayId: 1,
    slot: 3,
    kind: "ABOVE",
    outcomes: 2,
    edges8: [STRIKE.toString()],
    multiplierSnapshot: "1000000000000000000",
    edgesShareEquivalent8: [],
    shareEquivalentNote: "display only",
    priorWad: [],
    bWad: "1",
    budget: "1",
    baseFeeBps: 50,
    rampMaxBps: 0,
    state: "TRADING",
    // Distinct prices so an index mix-up shows: outcome 0 (No / Down) 0.30, outcome 1 (Yes / Up) 0.70.
    lastPricesWad: ["300000000000000000", "700000000000000000"],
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
const above = market({});
const updown = market({ kind: "UPDOWN", edges8: [] });
const range = market({
  kind: "RANGE",
  outcomes: 5,
  edges8: RANGE_EDGES.map(String),
  lastPricesWad: ["1", "2", "3", "4", "5"].map((x) => `${x}00000000000000000`),
});

describe("outcome labels follow the contract's indexes", () => {
  test("ABOVE: index 1 is Yes, index 0 is No", () => {
    expect(outcomeLabels("ABOVE", [STRIKE])).toEqual(["No", "Yes"]);
    expect(outcomeLabels("ABOVE", [STRIKE])[1]).toBe("Yes");
    expect(toMarketView(above, [above]).labels).toEqual(["No", "Yes"]);
  });
  test("UPDOWN: index 1 is Up, index 0 is Down", () => {
    expect(outcomeLabels("UPDOWN", [])).toEqual(["Down", "Up"]);
    expect(toMarketView(updown, [updown]).labels).toEqual(["Down", "Up"]);
  });
  test("RANGE: ascending buckets", () => {
    expect(outcomeLabels("RANGE", RANGE_EDGES)).toEqual([
      "< $184.00",
      "$184.00 – $187.00",
      "$187.00 – $189.00",
      "$189.00 – $192.00",
      "≥ $192.00",
    ]);
  });
  test("ABOVE: a close above the strike resolves to 1 = Yes, below to 0 = No", () => {
    const yes = settlement.marketOutcome("ABOVE", [STRIKE], close(STRIKE + 100_000_000n), null);
    expect(yes.winner).toBe(1);
    expect(outcomeLabels("ABOVE", [STRIKE])[yes.winner as number]).toBe("Yes");
    const no = settlement.marketOutcome("ABOVE", [STRIKE], close(STRIKE - 100_000_000n), null);
    expect(no.winner).toBe(0);
    expect(outcomeLabels("ABOVE", [STRIKE])[no.winner as number]).toBe("No");
  });
  test("UPDOWN: a close above the open resolves to 1 = Up, below to 0 = Down", () => {
    const open = { final: true, dayVoid: NONE, price8: STRIKE, conf8: 1n };
    const up = settlement.marketOutcome("UPDOWN", [], close(STRIKE + 100_000_000n), open);
    expect(up.winner).toBe(1);
    expect(outcomeLabels("UPDOWN", [])[up.winner as number]).toBe("Up");
    const down = settlement.marketOutcome("UPDOWN", [], close(STRIKE - 100_000_000n), open);
    expect(down.winner).toBe(0);
    expect(outcomeLabels("UPDOWN", [])[down.winner as number]).toBe("Down");
  });
  test("RANGE: a close between edges 1 and 2 resolves to 2 = the third ascending bucket", () => {
    const r = settlement.marketOutcome("RANGE", RANGE_EDGES, close(18_800_000_000n), null);
    expect(r.winner).toBe(2);
    expect(outcomeLabels("RANGE", RANGE_EDGES)[2]).toBe("$187.00 – $189.00");
  });
  test("labels without the market's edges agree with outcomeLabels", () => {
    for (const kind of ["ABOVE", "UPDOWN"] as Kind[]) {
      for (const i of [0, 1]) {
        expect(positionLabel(kind, i)).toBe(outcomeLabels(kind, [STRIKE])[i] as string);
        expect(outcomeLabel(kind, i)).toBe(outcomeLabels(kind, [STRIKE])[i] as string);
      }
      expect(positionLabel(kind, 2)).toBe("Outcome 3");
      expect(outcomeLabel(kind, 2)).toBe("Outcome 3");
    }
    expect(positionLabel("RANGE", 2)).toBe("Bucket 3");
    expect(outcomeLabel("RANGE", 2)).toBe("Bucket 3");
  });
  test("the settlement page's winner names come from the same labels", () => {
    expect(winnerLabel("ABOVE", [STRIKE.toString()], 1).startsWith("Yes")).toBe(true);
    expect(winnerLabel("ABOVE", [STRIKE.toString()], 0).startsWith("No")).toBe(true);
    expect(winnerLabel("UPDOWN", [], 1)).toBe("Up");
    expect(winnerLabel("UPDOWN", [], 0)).toBe("Down");
  });
});

describe("display order and default selection", () => {
  test("displayOrder: Yes and Up first, Range ascending", () => {
    expect(displayOrder("ABOVE", 2)).toEqual([1, 0]);
    expect(displayOrder("UPDOWN", 2)).toEqual([1, 0]);
    expect(displayOrder("RANGE", 5)).toEqual([0, 1, 2, 3, 4]);
    expect(displayOrder("RANGE", 3)).toEqual([0, 1, 2]);
  });
  test("outcomePicks: shown in display order, each carrying its on-chain index and price", () => {
    const picks = outcomePicks(toMarketView(above, [above]));
    expect(picks.map((p) => p.label)).toEqual(["Yes", "No"]);
    expect(picks.map((p) => p.index)).toEqual([1, 0]);
    expect(picks.map((p) => p.priceWad)).toEqual([
      700_000_000_000_000_000n,
      300_000_000_000_000_000n,
    ]);
    expect(outcomePicks(toMarketView(updown, [updown])).map((p) => p.label)).toEqual([
      "Up",
      "Down",
    ]);
    const r = outcomePicks(toMarketView(range, [range]));
    expect(r.map((p) => p.index)).toEqual([0, 1, 2, 3, 4]);
    expect(r[2]?.label).toBe("$187.00 – $189.00");
  });
  test("default selection: Yes for Strike, Up for Up/down, the middle Range bucket", () => {
    expect(defaultOutcome("ABOVE", 2)).toBe(1);
    expect(defaultOutcome("UPDOWN", 2)).toBe(1);
    expect(defaultOutcome("RANGE", 5)).toBe(2);
    expect(defaultOutcome("RANGE", 3)).toBe(1);
  });
  test("reference price: the Yes price for Strike, the Up price for Up/down", () => {
    expect(referencePrice(above)).toBe(700_000_000_000_000_000n);
    expect(referencePrice(updown)).toBe(700_000_000_000_000_000n);
    expect(referencePrice(range)).toBe(300_000_000_000_000_000n);
  });
});

describe("the ticket's choice reaches the quote and the order as the on-chain index", () => {
  const QUOTE = { total: "123456" };
  function chosen(m: ApiMarket, label: string) {
    const view = toMarketView(m, [m]);
    const pick = outcomePicks(view).find((p) => p.label === label);
    if (!pick) throw new Error(`no ${label} pick`);
    return { view, outcome: pick.index };
  }
  test("Yes on a Strike market buys outcome 1", () => {
    const { view, outcome } = chosen(above, "Yes");
    const q = quoteRequest({ outcome, shares: 10n, side: "buy", account: null });
    expect(q).toEqual({ outcome: 1, shares: 10n, side: "buy", account: undefined });
    const r = { outcome, shares: 10n, quote: QUOTE, slippageBps: 50 };
    expect(buyInput(view, r, true)).toEqual({
      market: above.address,
      outcome: 1,
      shares: 10n,
      quotedTotal: 123_456n,
      slippageBps: 50,
      haltTs: 1900,
      relayAllowed: true,
    });
    expect(sellInput(view, r).outcome).toBe(1);
  });
  test("No on a Strike market buys outcome 0", () => {
    const { view, outcome } = chosen(above, "No");
    expect(
      buyInput(view, { outcome, shares: 1n, quote: QUOTE, slippageBps: 50 }, false).outcome,
    ).toBe(0);
  });
  test("Up on an Up/down market buys outcome 1, Down outcome 0", () => {
    const up = chosen(updown, "Up");
    expect(
      quoteRequest({ outcome: up.outcome, shares: 5n, side: "buy", account: null }).outcome,
    ).toBe(1);
    const r = { outcome: up.outcome, shares: 5n, quote: QUOTE, slippageBps: 50 };
    expect(buyInput(up.view, r, true).outcome).toBe(1);
    const down = chosen(updown, "Down");
    expect(buyInput(down.view, { ...r, outcome: down.outcome }, true).outcome).toBe(0);
  });
  test("the first button shown and the default selection are Yes / Up = outcome 1", () => {
    for (const m of [above, updown]) {
      const view = toMarketView(m, [m]);
      const first = outcomePicks(view)[0];
      expect(first?.index).toBe(1);
      expect(first?.index).toBe(defaultOutcome(m.kind, view.pricesWad.length));
    }
  });
});

describe("outcome buttons: a click chooses the on-chain index, never the display position", () => {
  function clicks(m: ApiMarket, selected: number) {
    const chosen: number[] = [];
    const buttons = outcomeButtons(toMarketView(m, [m]), selected, (i) => chosen.push(i));
    return { buttons, chosen };
  }
  test("Strike: the first button is Yes and chooses 1; No chooses 0", () => {
    const { buttons, chosen } = clicks(above, 1);
    expect(buttons.map((b) => b.label)).toEqual(["Yes", "No"]);
    expect(buttons.map((b) => b.pressed)).toEqual([true, false]);
    expect(buttons.map((b) => b.priceWad)).toEqual([
      700_000_000_000_000_000n,
      300_000_000_000_000_000n,
    ]);
    buttons[0]?.choose();
    buttons[1]?.choose();
    expect(chosen).toEqual([1, 0]);
  });
  test("Up/down: the first button is Up and chooses 1", () => {
    const { buttons, chosen } = clicks(updown, 0);
    expect(buttons.map((b) => b.label)).toEqual(["Up", "Down"]);
    expect(buttons.map((b) => b.pressed)).toEqual([false, true]);
    buttons.find((b) => b.label === "Up")?.choose();
    expect(chosen).toEqual([1]);
  });
  test("Range: buttons ascending, each choosing its bucket", () => {
    const { buttons, chosen } = clicks(range, 2);
    expect(buttons.map((b) => b.pressed)).toEqual([false, false, true, false, false]);
    for (const b of buttons) b.choose();
    expect(chosen).toEqual([0, 1, 2, 3, 4]);
    expect(new Set(buttons.map((b) => b.key)).size).toBe(5);
  });
});
