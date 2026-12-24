// The settlement page's panels as a visitor reads them (Chainlink settlement spec §11.5, §11.8), rendered to text.
import { describe, expect, test } from "bun:test";
import { proof, settlement } from "@closari/core";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type Live, LiveContext } from "../../src/app/context.ts";
import {
  BrowserPanel,
  marketFacts,
  NoRecord,
  SettlementRecord,
} from "../../src/app/Settlement.tsx";
import { Picker } from "../../src/app/Settlements.tsx";
import type { Settlement, StatusSettlement } from "../../src/live/api/types.ts";
import { browserRun, checkInBrowser } from "../../src/live/proof.ts";
import {
  expiredRecord,
  failedRecord,
  fakeClient,
  incompleteRecord,
  malformedRecord,
  pausedRecord,
  refusedRecord,
  settledRecord,
  tradingRecord,
  verified,
} from "../fixtures/settlement-records.ts";

const live = { cfg: { explorerUrl: null } } as unknown as Live;
const markup = (el: ReactElement): string =>
  renderToStaticMarkup(<LiveContext.Provider value={live}>{el}</LiveContext.Provider>).replaceAll(
    "&#x27;",
    "'",
  );
const text = (el: ReactElement): string =>
  markup(el)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
/** The page's record: the Close, round, guard and market panels and the API's verification. */
const page = (b: Settlement) =>
  text(<SettlementRecord b={b} reader={fakeClient(settledRecord())} />);
/** The browser panel after a check through `client` (null: on the record alone). */
const panel = async (b: Settlement, client = fakeClient(settledRecord())) =>
  text(
    <BrowserPanel
      b={b}
      run={{ kind: "done", result: await checkInBrowser(b, client) }}
      onRun={() => {}}
    />,
  );
const NO_OUTCOME = "Outcome recomputed from the price";
const VOID_LINE = "Every market recomputed as void: matches the on-chain result";
const NOT_FINAL = "Not final yet";
const RECORD = "The record's word, not read from the chain";
const guardianVoid = (m: proof.BundleMarket): proof.BundleMarket => ({
  ...m,
  state: "VOIDED",
  voidReason: "GUARDIAN",
  winner: null,
});

describe("find a settlement", () => {
  const row = (date: string, final: boolean) =>
    ({ ticker: "NVDA", date, final }) as StatusSettlement;

  test("between a bell and the settlement, the form opens on the last final day", () => {
    const html = markup(<Picker rows={[row("2026-11-27", false), row("2026-11-25", true)]} />);
    expect(html).toContain('value="2026-11-25"');
    expect(html).not.toContain("2026-11-27");
    expect(html).not.toContain("disabled");
  });

  test("with no final day the date is empty and the button waits for one", () => {
    const html = markup(<Picker rows={[row("2026-11-27", false)]} />);
    expect(html).toContain('type="date" required="" value=""');
    expect(html).toContain("disabled");
  });
});

describe("settlement page", () => {
  test("the shared rule, whole, in a paragraph each for the price, the halt and the voids", () => {
    const b = settledRecord();
    expect(page(b)).toContain(settlement.CLOSE_RULE_TEXT);
    const html = markup(<SettlementRecord b={b} reader={fakeClient(b)} />);
    for (const rule of [settlement.SETTLEMENT_RULE, settlement.HALT_RULE, settlement.VOID_RULE])
      expect(html).toContain(`<p>${rule}</p>`);
  });

  test("a day settled at a price", async () => {
    const t = page(settledRecord());
    expect(t).toContain("Settlement price, token terms $190.15");
    expect(t).toContain(
      "Level 1 Rule-checked. The round in this record is the last Chainlink round",
    );
    expect(t).toContain("Outcome recomputed from the price: matches the on-chain result");
  });

  test("a day with one market, the strike at the listing's price: one row, checked like any other", async () => {
    const all = settledRecord();
    const above = all.markets.find((m) => m.kind === "ABOVE") as (typeof all.markets)[number];
    const b = { ...all, markets: [above] };
    expect(marketFacts(b, null)).toHaveLength(1);
    const run = browserRun(await checkInBrowser(b, null));
    const [row] = marketFacts(b, run);
    expect([row?.kind, row?.edges.length]).toEqual(["Strike", 1]);
    expect(row?.result).toMatch(/^Resolved: (Yes, above|No, not above|No)/);
    expect(page(b)).toContain("Settlement price, token terms $190.15");
    expect(page(b)).not.toMatch(/Range|Bucket/);
  });

  describe("a tie pays the opening prices, and this browser compares them with the chain", () => {
    const half = 500_000_000_000_000_000n;
    const tied = (reason: string, paid: bigint[]) => {
      const all = settledRecord();
      const above = all.markets.find((m) => m.kind === "ABOVE") as (typeof all.markets)[number];
      const market = {
        ...above,
        state: "VOIDED",
        winner: null,
        voidReason: reason,
        voidPricesWad: paid.map(String),
      } as typeof above;
      return { b: { ...all, markets: [market] }, at: market.address };
    };
    const row = async (reason: string, paid: bigint[], chain: bigint[] | null) => {
      const { b, at } = tied(reason, paid);
      const client = fakeClient(b, chain ? { openings: { [at]: chain } } : {});
      const r = await checkInBrowser(b, client);
      return marketFacts(b, browserRun(r), r.openings)[0];
    };
    test("the same prices on the chain", async () => {
      for (const reason of ["TIE_ZONE", "CORP_ACTION"]) {
        const m = await row(reason, [half, half], [half, half]);
        expect(m?.voidPrices).toBe("Yes 50.0¢ · No 50.0¢ (opening prices)");
        expect(m?.openings).toBe(
          "These are the opening prices, read from the market on the chain.",
        );
      }
    });
    test("other prices on the chain are said, and so is nothing when it could not be read", async () => {
      const other = await row("TIE_ZONE", [half, half], [half - 1n, half + 1n]);
      expect(other?.openings).toBe(
        "These are not the opening prices that the market on the chain has.",
      );
      expect((await row("TIE_ZONE", [half, half], null))?.openings).toBeNull();
    });
    test("a void that pays an average is not compared", async () => {
      const m = await row("ORACLE_PAUSED", [half, half], [half - 1n, half + 1n]);
      expect([m?.voidPrices, m?.openings]).toEqual(["Yes 50.0¢ · No 50.0¢", null]);
    });
  });

  test("an expired day: nobody settled the close, no price and no outcome", async () => {
    const b = await expiredRecord();
    for (const t of [page(b), await panel(b)]) {
      expect(t).toContain(
        "Level 1 Rule-checked. Nobody settled the close in time, so there is no round, and every market of the day voids.",
      );
      expect(t).toContain(VOID_LINE);
      expect(t).not.toContain(NO_OUTCOME);
      expect(t).not.toContain("every outcome recomputes");
    }
    expect(page(b)).toContain("Settlement price, token terms None: the day expired");
  });

  test("a guard-voided day: the number is the refused round's price, never the settlement price", async () => {
    const b = await refusedRecord();
    const t = page(b);
    expect(t).toContain("Settlement price, token terms None: a guard refused the round");
    expect(t).toContain("Price of the refused round, token terms $190.15");
    expect(t).toContain(
      "A guard refused that round, so the day is void and no outcome is computed from the price. This was checked on the record alone.",
    );
    for (const s of [t, await panel(b, fakeClient(b))]) {
      expect(s).toContain(VOID_LINE);
      expect(s).not.toContain(NO_OUTCOME);
      expect(s).not.toContain("every outcome recomputes");
    }
  });

  test("a pause void below level 3 is what the record says, on both panels, never a checked void", async () => {
    const plain = pausedRecord();
    const b = await verified(plain, proof.viemChainReader(fakeClient(plain), false));
    expect([b.verification?.level, b.verification?.ok]).toEqual([2, true]);
    for (const s of [page(b), await panel(b, fakeClient(b))]) {
      expect(s).toContain(
        "This record says that an oracle pause voided the day, so no outcome is computed from the price. Only level 3 reads that from the chain.",
      );
      expect(s).toContain(
        "This record says that an oracle pause voided the day, and every final market in it is void.",
      );
      expect(s).toContain(
        "The corporate-action and pause flags come from this record; only level 3 reads them from the chain.",
      );
      expect(s).not.toContain("A guard refused that round");
      expect(s).not.toContain(VOID_LINE);
    }
    // The market cells claim no match either.
    const run = browserRun(await checkInBrowser(b, null));
    for (const m of marketFacts(b, run)) expect([m.api, m.browser]).toEqual([RECORD, RECORD]);
    // The token was read at the settlement block: the void is checked there. Level 2 is enough when only the feed's
    // latest round could not be told apart in that block.
    const v = b.verification as proof.Verification;
    const checks = { ...v.checks, "archive.token": true };
    for (const level of [2, 3] as const) {
      const read: Settlement = {
        ...b,
        verification: { ...v, checks, level, rpc: "archive", notes: [] },
      };
      const t = page(read);
      expect(t).toContain("A guard refused that round, so the day is void");
      expect(t).toContain(VOID_LINE);
      expect(t).not.toContain("This record says that");
      for (const m of marketFacts(read, null)) expect(m.api).toBe("Matches the on-chain result");
    }
  });

  test("while every market still trades, no text claims a match", async () => {
    const b = await tradingRecord();
    for (const s of [page(b), await panel(b, fakeClient(b))]) {
      expect(s).toContain("No market is final yet");
      expect(s).not.toMatch(/matches the on-chain result|every outcome recomputes/i);
    }
    const run = browserRun(await checkInBrowser(b, fakeClient(b)));
    for (const m of marketFacts(b, run)) expect([m.api, m.browser]).toEqual([NOT_FINAL, NOT_FINAL]);
    // A record that could not be recomputed is not "Not final yet" in either column.
    const bad = await verified({ ...b, tieBandBps: 500 });
    const none = browserRun(await checkInBrowser(bad, null));
    for (const m of marketFacts(bad, none))
      expect([m.api, m.browser]).toEqual(["Not recomputed", "Not recomputed"]);
  });

  test("a guardian's void before the bell makes no match while the other markets still trade", async () => {
    const day = await tradingRecord();
    const guarded = { ...day, markets: day.markets.map((m, i) => (i ? m : guardianVoid(m))) };
    const b = await verified(guarded);
    for (const s of [page(b), await panel(b, fakeClient(b))]) {
      expect(s).toContain("No market is final yet");
      expect(s).not.toMatch(/matches the on-chain result|every outcome recomputes/i);
    }
    expect(marketFacts(b, null).map((m) => m.api)).toEqual([
      RECORD,
      ...b.markets.slice(1).map(() => NOT_FINAL),
    ]);
  });

  test("an incomplete record shows its reason and nothing else of the record", () => {
    const t = page(incompleteRecord());
    expect(t).toContain(
      "Closari's indexer stored this record as incomplete: no DayListed row is indexed for the day.",
    );
    expect(t).not.toContain("Settlement price");
    expect(t).not.toContain("Check in this browser");
  });

  test("a record that was checked and failed says that checks failed, never 'Not checked'", async () => {
    const b = await failedRecord();
    for (const t of [page(b), await panel(b)]) {
      expect(t).toContain("Reached level 0 Checks failed.");
      expect(t).not.toContain("Not checked");
      // Every market still resolves the same way: only the price is off, so no line blames the outcomes.
      expect(t).toContain("Recomputed price, void or outcome: differs from the on-chain result");
      expect(t).not.toContain(NO_OUTCOME);
    }
  });

  test("a malformed record says 'Not recomputed', not 'Not final yet'", async () => {
    const b = await malformedRecord();
    for (const t of [page(b), await panel(b)]) {
      expect(t).toContain("Reached level 0 Checks failed.");
      expect(t).toContain("Not recomputed");
      expect(t).not.toContain("Not final yet");
    }
  });

  test("level 0 without any check stays 'Not checked'", () => {
    const b = settledRecord();
    const v = b.verification as proof.Verification;
    const t = page({ ...b, verification: { ...v, level: 0, checks: {}, recomputeOk: null } });
    expect(t).toContain("Level 0 Not checked. Only the settlement event was read");
    expect(t).toContain("Not recomputed");
  });

  test("level 2 names who read the feed: the indexer on the API's panel, this browser on its own", async () => {
    const plain = settledRecord();
    const b = await verified(plain, proof.viemChainReader(fakeClient(plain), false));
    const api = page(b);
    expect(api).toContain("were read from the Chainlink feed by Closari's indexer.");
    expect(api).not.toContain("by this browser");
    const mine = await panel(b);
    expect(mine).toContain("were read from the Chainlink feed by this browser.");
    expect(mine).not.toContain("by Closari's indexer");
    expect(mine).not.toContain("Disagreement");
  });

  test("the verifier line names a block only when the chain was read", async () => {
    expect(page(await expiredRecord())).toContain("Verifier core-chainlink-3, chain reads: none.");
    const plain = settledRecord();
    const b = await verified(plain, proof.viemChainReader(fakeClient(plain), false));
    expect(page(b)).toContain("chain reads: current, at block 1,300.");
  });

  test("a day without a record: not settled yet, or none for this token and date", () => {
    expect(text(<NoRecord />)).toContain("Not settled yet, or no record for this token and date.");
  });
});
