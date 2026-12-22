// The planted cases are worked out by hand in src/synthetic.ts. Here the reference run replays the dataset's files, and
// each result must equal the one written by hand.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type proof, settlement } from "@closari/core";
import { readDataset, renderDataset, verifyDataset } from "../../src/dataset.ts";
import { type Past, RULES, type Rules, replay } from "../../src/reference.ts";
import { syntheticDataset } from "../../src/synthetic.ts";
import type { Case, Expected } from "../../src/types.ts";

const DIR = join(import.meta.dir, "../../../../replay/datasets/synthetic");
const d = readDataset(DIR);
const cases = d.manifest.cases as Case[];
const { VoidReason } = settlement;

type Round = settlement.Round;
type Listed = Exclude<Expected, { refused: string }>;

const known = (t: proof.TokenState | "unknown" | undefined): proof.TokenState => {
  if (t === undefined || t === "unknown")
    throw new Error("the synthetic token state is always known");
  return t;
};
const listedOn = (ticker: string, iso: string): Listed =>
  cases.find((c) => c.ticker === ticker && c.iso === iso)?.expected as Listed;

const written = cases.map(({ ticker, iso, expected }) => ({
  ticker,
  iso,
  token: "read",
  ...expected,
}));
/** The token-days on which a replay with this rule differs from the results written by hand. */
const wrongDays = (change: Partial<Rules>): string[] =>
  replay(d, { ...RULES, ...change })
    .filter((r, i) => !Bun.deepEquals(r, written[i]))
    .map((r) => `${r.ticker} ${r.iso}`);

describe("the committed synthetic dataset", () => {
  test("is what the generator writes, byte for byte, and verifies", () => {
    for (const [file, text] of renderDataset(syntheticDataset()))
      expect(readFileSync(join(DIR, file), "utf8") === text ? "same" : file).toBe("same");
    expect(verifyDataset(DIR)).toEqual({ errors: [], tokenDays: 35 });
  });

  test("covers 12 listed days and 3 tickers, each token-day with an expected result but one", () => {
    const days = d.sessions.filter((s) => s.listed).map((s) => s.iso);
    expect(days).toEqual([
      ...["2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20", "2026-11-23", "2026-11-24"],
      ...["2026-11-25", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"],
    ]);
    const tickers = d.manifest.tickers.map((t) => t.ticker);
    expect(tickers).toEqual(["SYNA", "SYNB", "SYNC"]);
    const all = tickers.flatMap((t) => days.map((iso) => `${t} ${iso}`));
    expect(cases.map((c) => `${c.ticker} ${c.iso}`)).toEqual(
      all.filter((x) => x !== "SYNC 2026-11-20"),
    );
    expect(d.manifest.missed).toEqual([{ ticker: "SYNC", iso: "2026-11-20" }]);
  });

  test("settles at the earliest second the contract accepts, 301 s after the bell", () => {
    for (const b of d.blocks) {
      const s = d.sessions.find((x) => x.iso === b.iso);
      expect(b.settlement.ts - (s?.closeTs ?? 0)).toBe(301);
    }
  });

  test("leaves no doubt about which rounds a block sees", () => {
    const seconds = new Set(d.blocks.flatMap((b) => [b.listing.ts, b.settlement.ts]));
    for (const r of Object.values(d.rounds).flat()) expect(seconds.has(r.updatedAt)).toBe(false);
  });

  test("has no feed silence over 24 hours outside weekends, except the two planted ones", () => {
    const silences: string[] = [];
    for (const [ticker, rounds] of Object.entries(d.rounds)) {
      const times = rounds.map((r) => r.updatedAt).sort((a, b) => a - b);
      times.slice(2).forEach((t, k) => {
        const from = times[k + 1] as number;
        const weekend = new Date(from * 1000).getUTCDay() >= 5 && t - from > 172_800;
        if (t - from - (weekend ? 172_800 : 0) > 86_400)
          silences.push(`${ticker} ${new Date(from * 1000).toISOString().slice(0, 10)}`);
      });
    }
    expect(silences).toEqual(["SYNA 2026-12-01", "SYNA 2026-12-03"]);
  });
});

describe("the planted cases", () => {
  const plantedOn = (name: string) =>
    cases.filter((c) => c.plants.includes(name)).map((c) => `${c.ticker} ${c.iso}`);

  test("every case the M8 spec (§6.3) and the plan ask for is there", () => {
    const wanted = {
      "round-seconds-before-the-bell": ["SYNA 2026-11-17"],
      "round-seconds-after-the-bell": ["SYNA 2026-11-18"],
      "round-at-the-bell": ["SYNA 2026-11-19"],
      "stale-feed": ["SYNA 2026-12-04"],
      "misscaled-opening-round": ["SYNB 2026-11-20", "SYNC 2026-12-03"],
      "phase-change-after-the-bell": ["SYNB 2026-11-18"],
      "phase-change-before-the-bell": ["SYNB 2026-11-19"],
      "no-round-before-the-bell": ["SYNB 2026-11-23"],
      "tie-strike-minus-500": ["SYNA 2026-12-01"],
      "tie-strike-minus-300": ["SYNA 2026-11-24"],
      "tie-strike-minus-150": ["SYNA 2026-11-20"],
      "tie-strike-plus-150": ["SYNA 2026-11-19", "SYNA 2026-11-25", "SYNA 2026-12-03"],
      "tie-strike-plus-300": ["SYNA 2026-11-25"],
      "tie-strike-plus-500": ["SYNA 2026-11-30"],
      "tie-range-lower-edge": ["SYNA 2026-11-20"],
      "tie-range-upper-edge": ["SYNA 2026-11-19", "SYNA 2026-11-25", "SYNA 2026-12-03"],
      "tie-at-the-band-boundary": ["SYNA 2026-11-20", "SYNA 2026-11-25", "SYNA 2026-12-03"],
      "corporate-action-within-an-hour-after-the-bell": ["SYNB 2026-12-01"],
      "reference-written-after-the-bell-before": [
        "SYNA 2026-11-19",
        "SYNA 2026-11-24",
        "SYNA 2026-12-03",
      ],
      "reference-from-a-new-phase": ["SYNB 2026-11-19"],
      "late-listing-after-an-overnight-move": ["SYNB 2026-12-04"],
      "listing-refused-by-the-close-before": ["SYNC 2026-11-25"],
      "reference-after-a-void-day": [
        ...["SYNB 2026-11-23", "SYNB 2026-11-24", "SYNB 2026-11-25", "SYNB 2026-12-02"],
        "SYNC 2026-12-04",
      ],
      "reference-after-an-early-close": ["SYNA 2026-11-30", "SYNB 2026-11-30", "SYNC 2026-11-30"],
      "reference-after-a-missed-day": ["SYNC 2026-11-23"],
      "split-at-the-open": ["SYNC 2026-11-18"],
      "reference-after-the-split": ["SYNC 2026-11-19"],
      "dividend-step-after-listing": ["SYNC 2026-12-01"],
      "reference-after-the-dividend-step": ["SYNC 2026-12-02"],
      "dividend-step-off-the-ex-date": ["SYNC 2026-11-24"],
    };
    for (const [name, days] of Object.entries(wanted))
      expect({ [name]: plantedOn(name) }).toEqual({ [name]: days });
  });

  test("a tie plant names exactly the strikes and edges that tie", () => {
    const names = ["minus-500", "minus-300", "minus-150", "plus-150", "plus-300", "plus-500"];
    for (const c of cases) {
      const ties = ("above" in c.expected ? c.expected.above : [])
        .map((m, k) => (m.outcome === "TIE_ZONE" ? `tie-strike-${names[k]}` : ""))
        .filter(Boolean);
      expect(c.plants.filter((p) => p.startsWith("tie-strike-"))).toEqual(ties);
    }
  });

  test("the price moves 5% over the missed day and over the night, and each reference has it", () => {
    const missed = BigInt(listedOn("SYNC", "2026-11-19").close.price8);
    expect(BigInt(listedOn("SYNC", "2026-11-23").reference.price8) * 100n).toBe(missed * 105n);
    const evening = BigInt(listedOn("SYNB", "2026-12-03").close.price8);
    expect(BigInt(listedOn("SYNB", "2026-12-04").reference.price8) * 100n).toBe(evening * 95n);
  });

  test("the replay gives one result for each token-day of the dataset, by ticker and day", () => {
    const days = replay(d).map((r) => `${r.ticker} ${r.iso}`);
    expect(days).toEqual(cases.map((c) => `${c.ticker} ${c.iso}`));
    expect(days).toHaveLength(verifyDataset(DIR).tokenDays);
  });

  for (const c of cases)
    test(`${c.ticker} ${c.iso}: core agrees with the result worked out by hand`, () => {
      const mine = replay(d).find((r) => r.ticker === c.ticker && r.iso === c.iso);
      expect(mine).toEqual({ ticker: c.ticker, iso: c.iso, token: "read", ...c.expected });
    });
});

describe("the token states", () => {
  const read = (ticker: string, iso: string, when: "listing" | "settlement") =>
    known(d.tokens[ticker]?.find((t) => t.iso === iso)?.[when]);
  const wad = (s: string) => BigInt(s.replace(".", "").padEnd(19, "0"));

  test("the split triples the multiplier at the open while the token's price stays where it was", () => {
    expect(read("SYNC", "2026-11-18", "listing").uiMultiplier).toBe(wad("1.0125"));
    expect(read("SYNC", "2026-11-18", "settlement")).toEqual({
      uiMultiplier: wad("3.0375"),
      newUIMultiplier: wad("3.0375"),
      effectiveAt: 1_795_012_200n, // 2026-11-18, 14:30 UTC = 09:30 in New York
      oraclePaused: false,
    });
    const around = (d.rounds.SYNC ?? []).filter(
      (r) => Math.abs(r.updatedAt - 1_795_012_200) < 43_200,
    );
    expect(around.length).toBeGreaterThan(2);
    for (const r of around) {
      expect(r.answer).toBeGreaterThan(119_000_000_000n);
      expect(r.answer).toBeLessThan(123_000_000_000n);
    }
  });

  test("the pause starts after the bell: a read at the bell would miss it", () => {
    expect(read("SYNB", "2026-11-24", "listing").oraclePaused).toBe(false);
    expect(read("SYNB", "2026-11-24", "settlement").oraclePaused).toBe(true);
    expect(read("SYNB", "2026-11-25", "listing").oraclePaused).toBe(false);
  });

  test("a scheduled change shows in newUIMultiplier before it takes effect", () => {
    expect(read("SYNB", "2026-12-01", "settlement")).toEqual({
      uiMultiplier: wad("1"),
      newUIMultiplier: wad("1.004"),
      effectiveAt: 1_796_162_400n, // the bell, 1,796,158,800, plus 3,600
      oraclePaused: false,
    });
    expect(read("SYNB", "2026-12-02", "listing").uiMultiplier).toBe(wad("1.004"));
  });
});

// Each wrong rule must change exactly the token-days planted for it. The lists were written down before the test ran.
describe("the plants catch a wrong rule", () => {
  const closeAt = (closeRound: Rules["closeRound"]) => ({ closeRound });
  const newest = (rounds: readonly Round[]) =>
    rounds.reduce<Round | null>((a, r) => (a && a.updatedAt > r.updatedAt ? a : r), null);

  test("the right rules give no difference", () => expect(wrongDays({})).toEqual([]));

  test("a round at the bell that is not counted", () => {
    const strict = closeAt((r, c, p) => settlement.closeRule(r, c - 1, p));
    expect(wrongDays(strict)).toEqual(["SYNA 2026-11-19", "SYNB 2026-12-03"]);
  });

  test("a round chosen by its observation time", () => {
    const observed = closeAt((r, c, p) =>
      settlement.closeRule(
        r.map((x) => (x.startedAt <= c && x.updatedAt > c ? { ...x, updatedAt: c } : x)),
        c,
        p,
      ),
    );
    expect(wrongDays(observed)).toEqual(["SYNA 2026-11-18"]);
  });

  test("phases ignored: the newest round before the bell, whatever aggregator wrote it", () => {
    const anyPhase = closeAt((r, c) => newest(r.filter((x) => x.updatedAt <= c)));
    expect(wrongDays(anyPhase)).toEqual(["SYNB 2026-11-19", "SYNB 2026-11-23"]);
  });

  test("only the current phase", () => {
    const current = closeAt((r, c, p) =>
      newest(r.filter((x) => settlement.phaseOf(x.roundId) === p && x.updatedAt <= c)),
    );
    // Nobody could settle Nov 18 then, and Nov 19 is listed before voidExpired works.
    expect(wrongDays(current)).toEqual(["SYNB 2026-11-18", "SYNB 2026-11-19"]);
  });

  test("phases older than the previous one", () => {
    const back = closeAt((r, c, p) => {
      for (let q = p; q > 0n; q--) {
        const hit = settlement.closeRule(r, c, q);
        if (hit) return hit;
      }
      return null;
    });
    expect(wrongDays(back)).toEqual(["SYNB 2026-11-23"]);
  });

  test("a band that leaves out its boundary, or is measured on the strike", () => {
    const { absDiff } = settlement;
    const tie = (ties: (s: bigint, e: bigint, b: bigint) => boolean): Partial<Rules> => ({
      // A band of 0 leaves core's rule for the day void and the winner.
      outcome: (kind, es, close, band) =>
        close.dayVoid === VoidReason.NONE && es.some((e) => ties(close.price8, e, BigInt(band)))
          ? { state: "VOIDED", winner: null, voidReason: "TIE_ZONE" }
          : settlement.marketOutcome(kind, es, close, 0),
    });
    expect(wrongDays(tie((s, e, b) => absDiff(s, e) * 10_000n <= b * s))).toEqual([]);
    const strict = tie((s, e, b) => absDiff(s, e) * 10_000n < b * s);
    expect(wrongDays(strict)).toEqual(["SYNA 2026-11-20", "SYNA 2026-11-25"]);
    const onStrike = tie((s, e, b) => absDiff(s, e) * 10_000n <= b * e);
    expect(wrongDays(onStrike)).toEqual(["SYNA 2026-11-23", "SYNA 2026-11-25", "SYNA 2026-12-03"]);
  });

  test("a stale limit one second too short, or missing", () => {
    const guards = (change: (i: settlement.GuardInput) => Partial<settlement.GuardInput>) => ({
      closeGuards: (i: settlement.GuardInput) => settlement.closeGuards({ ...i, ...change(i) }),
    });
    expect(wrongDays(guards((i) => ({ updatedAt: i.updatedAt - 1 })))).toEqual(["SYNA 2026-12-02"]);
    expect(wrongDays(guards((i) => ({ updatedAt: i.closeTs })))).toEqual(["SYNA 2026-12-04"]);
    // Without the jump guard; SYNC's mis-scaled round is above int64 and still caught. SYNB's then bounds Nov 23.
    expect(wrongDays(guards((i) => ({ refPrice8: i.answer })))).toEqual([
      "SYNB 2026-11-20",
      "SYNB 2026-11-23",
    ]);
    expect(wrongDays(guards(() => ({ oraclePaused: false })))).toEqual(["SYNB 2026-11-24"]);
  });

  test("a reference that is the close of the day before, as it is or multiplied", () => {
    const days = [
      ...["SYNA 2026-11-24", "SYNA 2026-12-03", "SYNB 2026-11-19", "SYNB 2026-12-04"],
      ...["SYNC 2026-11-24", "SYNC 2026-11-25"],
    ];
    const stored = (price: (close: bigint, closeTs: number) => bigint): Partial<Rules> => ({
      listingRound: (visible, past) => {
        const latest = visible.at(-1) as Round;
        const close = RULES.listingBound(past);
        const { closeTs = 0 } = past[0] ?? {};
        return close === null ? latest : { ...latest, answer: price(close, closeTs) };
      },
    });
    expect(wrongDays(stored((close) => close))).toEqual(days);
    // Nov 23 to Nov 24 is the only change of SYNC's multiplier between two days that both close.
    const NOV_23 = 1_795_467_600;
    const step = stored((close, t) => (t === NOV_23 ? (close * 102n) / 100n : close));
    expect(wrongDays(step)).toEqual(days);
  });

  test("a reference that is the last round before the previous bell, not before the listing", () => {
    const early: Partial<Rules> = {
      listingRound: (visible, past) =>
        visible.filter((r) => r.updatedAt <= (past[0]?.closeTs ?? 0)).at(-1),
    };
    expect(wrongDays(early)).toEqual([
      ...["SYNA 2026-11-19", "SYNA 2026-11-24", "SYNA 2026-12-03"],
      ...["SYNB 2026-11-17", "SYNB 2026-11-19", "SYNB 2026-11-23", "SYNB 2026-11-24"],
      ...["SYNB 2026-11-25", "SYNB 2026-12-02", "SYNB 2026-12-04"],
      ...["SYNC 2026-11-19", "SYNC 2026-11-23", "SYNC 2026-11-24", "SYNC 2026-11-25"],
      ...["SYNC 2026-12-02", "SYNC 2026-12-04"],
    ]);
  });

  test("a reference that is the newest round, whatever aggregator wrote it", () => {
    const anyPhase = { listingRound: (visible: Round[]) => newest(visible) ?? undefined };
    expect(wrongDays(anyPhase)).toEqual(["SYNB 2026-11-20"]);
  });

  test("a listing without the bound, or bounded by a void day's price", () => {
    expect(wrongDays({ listingBound: () => null })).toEqual(["SYNC 2026-11-25"]);
    const evenVoid = { listingBound: ([before]: Past[]) => before?.day?.price8 ?? null };
    expect(wrongDays(evenVoid)).toEqual(["SYNB 2026-11-23"]);
  });

  test("a scheduled change that is ignored, cut off a second early, or never cut off", () => {
    const { scheduled } = RULES;
    const upTo = (s: number): Partial<Rules> => ({
      scheduled: (t, snap, from, c) => scheduled(t, snap, from, c + s),
    });
    expect(wrongDays({ scheduled: () => false })).toEqual(["SYNB 2026-12-01"]);
    expect(wrongDays(upTo(-1))).toEqual(["SYNB 2026-12-01"]);
    expect(wrongDays(upTo(86_400))).toEqual(["SYNC 2026-11-23"]);
  });
});
