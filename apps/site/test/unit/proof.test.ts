import { describe, expect, test } from "bun:test";
import type { proof } from "@closari/core";
import type { Envelope, Settlement, Status } from "../../src/live/api/types.ts";
import {
  type BrowserCheck,
  CHAIN_VOID_NOTE,
  checkInBrowser,
  disagreement,
  LEVEL_TEXT,
  levelHeading,
  levelText,
  proofCell,
  RECOMPUTE_CELL,
  recomputeCell,
  recomputeText,
  SCOPE_NOTE,
  voidPricesText,
  winnerLabel,
} from "../../src/live/proof.ts";
import statusFixture from "../fixtures/api/status.json" with { type: "json" };
import fixture from "../fixtures/settlement.json" with { type: "json" };

const clone = (): Settlement => structuredClone(fixture) as Settlement;

describe("checkInBrowser", () => {
  test("the fixture bundle is level 1 and its outcome recomputes", async () => {
    const c = await checkInBrowser(clone());
    expect([c.level, c.ok, c.recomputeOk]).toEqual([1, true, true]);
    expect(c.markets.map((m) => m.matches)).toEqual([true, true]);
    expect(c.checks).toContainEqual(["close.price8", true]);
    expect(c.notes.join(" ")).toContain("MockPyth");
  });

  test("a close price one unit off fails the recompute", async () => {
    const b = clone();
    b.close.price8 = (BigInt(b.close.price8 ?? "0") + 1n).toString();
    const c = await checkInBrowser(b);
    expect(c.recomputeOk).toBe(false);
    expect(c.ok).toBe(false);
    expect(c.checks).toContainEqual(["close.recompute", false]);
  });

  test("a decisive submission without its bytes is level 0", async () => {
    const b = clone();
    const last = b.close.submissions.at(-1) as proof.Submission;
    b.close.submissions[b.close.submissions.length - 1] = {
      ...last,
      updateData: null,
      source: "unavailable",
    };
    const c = await checkInBrowser(b);
    expect(c.level).toBe(0);
    expect(c.notes.join(" ")).toContain("unavailable");
  });
});

describe("wording", () => {
  test("no level sentence claims more than was checked", () => {
    for (const s of Object.values(LEVEL_TEXT))
      expect(s).not.toMatch(/proven|guarantee|trustless|secure|safe|verified on-chain/i);
    for (const s of [SCOPE_NOTE, CHAIN_VOID_NOTE])
      expect(s).not.toMatch(/proven|guarantee|trustless|secure/i);
  });

  test("level 0 starts with Not verified; every level is a fixed sentence", () => {
    expect(LEVEL_TEXT[0].startsWith("Not verified")).toBe(true);
    expect(LEVEL_TEXT[1]).toContain("This format carries no signature");
    expect(LEVEL_TEXT[2]).toContain("The guardian signatures were not checked");
    expect(LEVEL_TEXT[3]).toContain("pinned in this site's code");
    expect(SCOPE_NOTE).toContain("It does not read the chain");
    expect(CHAIN_VOID_NOTE).toBe(
      "Corporate-action and oracle-pause voids are taken from the chain, not recomputed.",
    );
  });

  test("a failed check reads 'reached level N'", () => {
    expect(levelHeading(2, true)).toBe("Level 2");
    expect(levelHeading(2, false)).toBe("Reached level 2");
  });

  test("level 2 after a pinned set's signatures fell short does not call the set unpinned", () => {
    const pinnedFailed = {
      "close.0.guardianSet": true,
      "close.0.signatures": true,
      "close.0.quorum": false,
    };
    const t = levelText(2, pinnedFailed);
    expect(t).not.toContain("not in the site's pinned list");
    expect(t).toContain(
      "The guardian signatures were checked against the guardian set pinned in this site's code and did not meet the quorum.",
    );
    expect(t).not.toMatch(/proven|guarantee|trustless|secure/i);
    // An unpinned set anywhere keeps the fixed level-2 sentence.
    expect(levelText(2, { ...pinnedFailed, "open.0.guardianSet": false })).toBe(LEVEL_TEXT[2]);
    expect(levelText(2, { "close.0.guardianSet": false })).toBe(LEVEL_TEXT[2]);
    // A pinned set that fails its expiry check (M5a core) is said so, not called a quorum failure.
    const expired = levelText(2, {
      "close.0.guardianSet": true,
      "close.0.guardianSetExpiry": false,
    });
    expect(expired).toContain("its expiry check did not pass");
    expect(expired).not.toContain("did not meet the quorum");
    // Other levels keep their fixed sentences.
    for (const l of [0, 1, 3] as const) expect(levelText(l, pinnedFailed)).toBe(LEVEL_TEXT[l]);
  });

  test("recompute lines", () => {
    expect(recomputeText(true)).toBe(
      "Outcome recomputed from the price: matches the on-chain result",
    );
    expect(recomputeText(false)).toBe(
      "Outcome recomputed from the price: differs from the on-chain result",
    );
    expect(recomputeText(null)).toBe("Not final yet");
  });

  test("table cells say verified only when every check passed", () => {
    // Level 1 carries no signature: never "Verified".
    expect(proofCell(1, true)).toBe("Level 1, checks passed");
    expect(proofCell(2, true)).toBe("Verified level 2");
    expect(proofCell(3, true)).toBe("Verified level 3");
    expect(proofCell(2, false)).toBe("Level 2, checks did not pass");
    expect(proofCell(1, false)).toBe("Level 1, checks did not pass");
    // Not served together (a stored bundle has verify_ok), and never "Verified" or "not reported".
    expect(proofCell(2, null)).toBe("Level 2");
    expect(proofCell(0, true)).toBe("Level 0, not verified");
    expect(proofCell(0, false)).toBe("Level 0, checks did not pass");
    expect(proofCell(null, null)).toBe("Not verified yet");
    expect(recomputeCell(true)).toBe(RECOMPUTE_CELL.match);
    expect(recomputeCell(false)).toBe(RECOMPUTE_CELL.differ);
    expect(recomputeCell(null)).toBe("Not recomputed");
  });

  test("a status settlement row's proof cell reads its verifyOk", () => {
    const rows = (statusFixture as Envelope<Status>).data.settlement;
    expect(rows.map((s) => proofCell(s.proofLevel, s.verifyOk))).toEqual(["Level 0, not verified"]);
    const [row] = rows;
    if (!row) throw new Error("fixture row");
    expect(proofCell(1, row.verifyOk)).toBe("Level 1, checks passed");
    expect(proofCell(1, false)).toBe("Level 1, checks did not pass");
  });

  test("winner labels follow the contract's outcome order", () => {
    expect(winnerLabel("ABOVE", ["18800000000"], 1)).toBe("Yes, above $188.00");
    expect(winnerLabel("ABOVE", ["18800000000"], 0)).toBe("No, below $188.00");
    expect(winnerLabel("UPDOWN", ["18800000000"], 1)).toBe("Up");
    expect(winnerLabel("UPDOWN", ["18800000000"], 0)).toBe("Down");
    const edges = ["18600000000", "18900000000", "19200000000"];
    // Range winners use the terminal's bucket labels (outcomeLabels): one wording everywhere.
    expect(winnerLabel("RANGE", edges, 0)).toBe("< $186.00");
    expect(winnerLabel("RANGE", edges, 2)).toBe("$189.00 – $192.00");
    expect(winnerLabel("RANGE", edges, 3)).toBe("≥ $192.00");
    expect(winnerLabel("RANGE", edges, 7)).toBe("Outcome 8");
  });

  test("void prices are labelled and shown in display order", () => {
    const w = (c: number) => (BigInt(c) * 10n ** 16n).toString();
    // On-chain order [No, Yes]: shown Yes first.
    expect(voidPricesText("ABOVE", ["18800000000"], [w(30), w(70)])).toBe("Yes 70.0¢ · No 30.0¢");
    expect(voidPricesText("UPDOWN", [], [w(45), w(55)])).toBe("Up 55.0¢ · Down 45.0¢");
    const edges = ["18600000000", "18900000000"];
    expect(voidPricesText("RANGE", edges, [w(20), w(50), w(30)])).toBe(
      "< $186.00 20.0¢ · $186.00 – $189.00 50.0¢ · ≥ $189.00 30.0¢",
    );
    expect(voidPricesText("ABOVE", ["18800000000"], [])).toBe("—");
  });
});

describe("disagreement", () => {
  const browser = (o: Partial<BrowserCheck> = {}): BrowserCheck => ({
    level: 1,
    ok: true,
    checks: [],
    notes: [],
    recomputeOk: true,
    markets: [],
    ...o,
  });
  const server = (o: Partial<proof.Verification> = {}): proof.Verification => ({
    level: 1,
    ok: true,
    checks: {},
    notes: [],
    recomputeOk: true,
    verifier: "core-proof-1",
    verifiedAtBlock: 1,
    ...o,
  });

  test("different levels", () => {
    expect(disagreement(server({ level: 2 }), browser())).toBe(
      "The API reported level 2; this browser found level 1.",
    );
  });

  test("same level, different recompute", () => {
    expect(disagreement(server({ recomputeOk: false }), browser())).toBe(
      "The API and this browser disagree on the recomputed outcome.",
    );
  });

  test("same level and recompute, different overall result", () => {
    expect(disagreement(server({ ok: false }), browser())).toBe(
      "The API and this browser disagree on whether every check passed.",
    );
  });

  test("agreement, or nothing from the API to compare", () => {
    expect(disagreement(server(), browser())).toBeNull();
    expect(disagreement(null, browser())).toBeNull();
  });
});
