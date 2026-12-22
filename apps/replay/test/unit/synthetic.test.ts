// The planted cases are worked out by hand in src/synthetic.ts. Here the dataset's files are replayed with
// @closari/core's rule functions, and each result must equal the one written by hand.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type proof, settlement, strikes } from "@closari/core";
import { readDataset, renderDataset, verifyDataset } from "../../src/dataset.ts";
import { syntheticDataset } from "../../src/synthetic.ts";
import type { Case, Expected } from "../../src/types.ts";

const DIR = join(import.meta.dir, "../../../../replay/datasets/synthetic");
const d = readDataset(DIR);
const cases = d.manifest.cases as Case[];
const { VoidReason } = settlement;

type Round = settlement.Round;
/** The rules under test. A variant below changes one of them, to prove that the data would show the mistake. */
type Rules = {
  close: (rounds: Round[], closeTs: number, phase: bigint) => Round | null;
  guards: (i: settlement.GuardInput) => number;
  scheduled: (t: proof.TokenState, snapshot: bigint, from: number, closeTs: number) => boolean;
  /** The reference taken from the close of the day before, or null to read the feed. */
  stored: (price8: bigint, snapshot: bigint, now: bigint) => bigint | null;
  /** Days the reference passes over to reach an older close. The right rule passes over none. */
  passOver: ("void" | "unlisted")[];
  tie: (s8: bigint, edge8: bigint, band: number) => boolean;
};
const RULES: Rules = {
  close: settlement.closeRule,
  guards: settlement.closeGuards,
  // Settlement spec §4.4, guard 1: a change that takes effect from the listing up to an hour after the bell.
  scheduled: (t, snapshot, from, closeTs) =>
    t.newUIMultiplier !== snapshot &&
    t.effectiveAt >= BigInt(from) &&
    t.effectiveAt <= BigInt(closeTs + settlement.CA_AFTER),
  // Settlement spec §8: a stored close counts only while the multiplier is the one its day was listed with.
  stored: (price8, snapshot, now) => (snapshot === now ? price8 : null),
  passOver: [],
  tie: settlement.tieZone,
};

const known = (t: proof.TokenState | "unknown" | undefined): proof.TokenState => {
  if (t === undefined || t === "unknown")
    throw new Error("the synthetic token state is always known");
  return t;
};

/** One token-day from the dataset's files. Earlier days are taken from their hand-written results, so a wrong rule
 *  shows on the days that test it and does not spread to the days after them. */
function replayDay(c: Case, rules: Rules): Expected {
  const spec = d.manifest.tickers.find((t) => t.ticker === c.ticker);
  const i = d.sessions.findIndex((s) => s.iso === c.iso);
  const session = d.sessions[i];
  const blocks = d.blocks.find((b) => b.iso === c.iso);
  if (!spec || !session || !blocks) throw new Error(`no data for ${c.ticker} ${c.iso}`);
  const tokenOn = (iso: string) => d.tokens[c.ticker]?.find((t) => t.iso === iso);
  const visible = (ts: number) => (d.rounds[c.ticker] ?? []).filter((r) => r.updatedAt <= ts);
  // The file is ordered by round id, so the last visible round is the proxy's latest one, in the current phase.
  const latestAt = (ts: number) => visible(ts).at(-1) as Round;

  // The listing: accepted by the factory, then the reference (settlement spec §8, C32).
  const listed = known(tokenOn(c.iso)?.listing);
  const snapshot = listed.uiMultiplier;
  expect(listed.oraclePaused).toBe(false);
  if (listed.newUIMultiplier !== snapshot)
    expect(listed.effectiveAt).toBeGreaterThan(session.closeTs + settlement.CA_AFTER);
  let reference: Expected["reference"] | null = null;
  for (const s of d.sessions.slice(Math.max(0, i - 3), i).reverse()) {
    const e = cases.find((x) => x.ticker === c.ticker && x.iso === s.iso)?.expected.close;
    if (!e) {
      if (rules.passOver.includes("unlisted")) continue;
      break;
    }
    // A day that nobody could settle is final only once voidExpired works: from closeTs + 7,201.
    if (e.dayVoid === "NO_PRICE")
      expect(blocks.listing.ts).toBeGreaterThan(s.closeTs + settlement.SETTLE_WINDOW + 1);
    if (e.dayVoid !== "NONE" && rules.passOver.includes("void")) continue;
    if (e.dayVoid !== "NONE") break;
    const p = rules.stored(BigInt(e.price8), known(tokenOn(s.iso)?.listing).uiMultiplier, snapshot);
    if (p !== null) reference = { price8: String(p), roundId: "0", closeOf: s.iso };
    break;
  }
  if (!reference) {
    const now = blocks.listing.ts;
    const latest = latestAt(now);
    const tickPrice8 = BigInt(spec.tickPrice8);
    expect(settlement.bootstrapReference({ ...latest, now, tickPrice8 })).toBeNull();
    reference = { price8: String(latest.answer), roundId: String(latest.roundId), closeOf: null };
  }

  // The strikes and edges.
  const ref8 = BigInt(reference.price8);
  const at = (bps: readonly number[]) => strikes.positional(ref8, bps, BigInt(spec.tickPrice8));
  const above = at(strikes.LAUNCH_STRIKE_BPS);
  const edges = at(strikes.LAUNCH_EDGE_BPS);
  expect([...above, ...edges]).not.toContain(0n);
  expect(settlement.rangeBucketNarrow(edges, spec.tieBandBps)).toBe(false);

  // The close, as the settling block sees it.
  const settling = blocks.settlement.ts;
  const token = known(tokenOn(c.iso)?.settlement);
  const round = rules.close(
    visible(settling),
    session.closeTs,
    settlement.phaseOf(latestAt(settling).roundId),
  );
  const dayVoid = !round
    ? VoidReason.NO_PRICE
    : rules.guards({
        corpAction:
          token.uiMultiplier !== snapshot ||
          rules.scheduled(token, snapshot, blocks.listing.ts, session.closeTs),
        oraclePaused: token.oraclePaused,
        answer: round.answer,
        updatedAt: round.updatedAt,
        closeTs: session.closeTs,
        refPrice8: ref8,
      });
  const price8 = round ? settlement.storedPrice8(round.answer) : 0n;
  const outcome = (kind: settlement.KindName, es: bigint[]) => {
    if (dayVoid === VoidReason.NONE && es.some((e) => rules.tie(price8, e, spec.tieBandBps)))
      return "TIE_ZONE";
    // With the ties taken out above, a band of 0 leaves core's rule for the day void and the winner.
    const band = rules.tie === settlement.tieZone ? spec.tieBandBps : 0;
    const o = settlement.marketOutcome(kind, es, { price8, dayVoid }, band);
    return (o.winner ?? o.voidReason) as Expected["range"]["outcome"];
  };
  return {
    reference,
    close: {
      roundId: String(round?.roundId ?? 0),
      price8: String(price8),
      dayVoid: settlement.voidReasonName(dayVoid),
    },
    above: above.map((e) => ({ strike8: String(e), outcome: outcome("ABOVE", [e]) })),
    range: { edges8: edges.map(String), outcome: outcome("RANGE", edges) },
  };
}

const wrongDays = (change: Partial<Rules>): string[] =>
  cases
    .filter((c) => !Bun.deepEquals(replayDay(c, { ...RULES, ...change }), c.expected))
    .map((c) => `${c.ticker} ${c.iso}`);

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
      const ties = c.expected.above
        .map((m, k) => (m.outcome === "TIE_ZONE" ? `tie-strike-${names[k]}` : ""))
        .filter(Boolean);
      expect(c.plants.filter((p) => p.startsWith("tie-strike-"))).toEqual(ties);
    }
  });

  test("over the missed day the token moves 5%, and the next reference has the move in it", () => {
    const on = (iso: string) => cases.find((c) => c.ticker === "SYNC" && c.iso === iso)?.expected;
    const before = BigInt(on("2026-11-19")?.close.price8 ?? 0);
    const after = BigInt(on("2026-11-23")?.reference.price8 ?? 0);
    expect(after * 100n).toBe(before * 105n);
  });

  for (const c of cases)
    test(`${c.ticker} ${c.iso}: core agrees with the result worked out by hand`, () => {
      expect(replayDay(c, RULES)).toEqual(c.expected);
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
  const closeAt = (pick: (rounds: Round[], closeTs: number, phase: bigint) => Round | null) => ({
    close: pick,
  });
  const newest = (rounds: Round[]) =>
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
    expect(wrongDays(current)).toEqual(["SYNB 2026-11-18"]);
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
    const strict = (s: bigint, e: bigint, b: number) => absDiff(s, e) * 10_000n < BigInt(b) * s;
    expect(wrongDays({ tie: strict })).toEqual(["SYNA 2026-11-20", "SYNA 2026-11-25"]);
    const onStrike = (s: bigint, e: bigint, b: number) => absDiff(s, e) * 10_000n <= BigInt(b) * e;
    expect(wrongDays({ tie: onStrike })).toEqual([
      "SYNA 2026-11-23",
      "SYNA 2026-11-25",
      "SYNA 2026-12-03",
    ]);
  });

  test("a stale limit one second too short, or missing", () => {
    const guards = (change: (i: settlement.GuardInput) => Partial<settlement.GuardInput>) => ({
      guards: (i: settlement.GuardInput) => settlement.closeGuards({ ...i, ...change(i) }),
    });
    expect(wrongDays(guards((i) => ({ updatedAt: i.updatedAt - 1 })))).toEqual(["SYNA 2026-12-02"]);
    expect(wrongDays(guards((i) => ({ updatedAt: i.closeTs })))).toEqual(["SYNA 2026-12-04"]);
    // Without the jump guard; SYNC's mis-scaled round is above int64 and still caught.
    expect(wrongDays(guards((i) => ({ refPrice8: i.answer })))).toEqual(["SYNB 2026-11-20"]);
    expect(wrongDays(guards(() => ({ oraclePaused: false })))).toEqual(["SYNB 2026-11-24"]);
  });

  test("a stored close used after the multiplier changed, as it is or multiplied", () => {
    // After the split and the other steps the day before is void, so the feed is read in any case.
    expect(wrongDays({ stored: (p) => p })).toEqual(["SYNC 2026-11-24"]);
    expect(wrongDays({ stored: (p, was, now) => (p * now) / was })).toEqual(["SYNC 2026-11-24"]);
  });

  test("a stored close from before a void day or an unlisted day", () => {
    expect(wrongDays({ passOver: ["void"] })).toEqual([
      ...["SYNB 2026-11-23", "SYNB 2026-11-24", "SYNC 2026-12-04"],
    ]);
    expect(wrongDays({ passOver: ["unlisted"] })).toEqual([
      ...["SYNA 2026-11-30", "SYNB 2026-11-30", "SYNC 2026-11-23", "SYNC 2026-11-30"],
    ]);
  });

  test("a stored close from before the split, multiplied or not", () => {
    const days = [
      ...["SYNB 2026-11-23", "SYNB 2026-11-24", "SYNB 2026-12-02"],
      ...["SYNC 2026-11-19", "SYNC 2026-11-24", "SYNC 2026-12-02", "SYNC 2026-12-04"],
    ];
    expect(wrongDays({ passOver: ["void"], stored: (p) => p })).toEqual(days);
    const multiplied = (p: bigint, was: bigint, now: bigint) => (p * now) / was;
    expect(wrongDays({ passOver: ["void"], stored: multiplied })).toEqual(days);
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
