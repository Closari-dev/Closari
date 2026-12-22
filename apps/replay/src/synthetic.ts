// The synthetic dataset (M8 spec §6.3): 12 listed days of three made-up tickers, with every awkward case planted on a
// known day. No clock, no random numbers: the same code always writes the same bytes.
//
// Every expected result below is worked out by hand and written down, never computed with the rule functions it is
// there to test. test/unit/synthetic.test.ts checks them against @closari/core.
//
// How to read the calculations
//   Times are seconds from the day's bell (16:00 New York). -7 is seven seconds before it.
//   Reference: always the feed's latest round when the day is listed. Most days are listed 6 minutes after the bell
//     before, when that is often still the close round. The close of the trading day directly before only bounds it, when
//     that day was listed and is not void: less than half of it or more than twice refuses the listing.
//   Strikes: reference x 0.95, 0.97, 0.985, 1.015, 1.03, 1.05, each to the nearest 0.50, a half going up.
//     "95.57 > 95.5" is that rounding. The RANGE edges are the two middle strikes, 0.985 and 1.015.
//   Bands: an edge E ties for prices from E / 1.005 to E / 0.995, both ends included (50 bps of the price).
//     Only the bands next to the price matter; all others are at least one strike further away.
//   Outcomes, in strike order: 1 above the strike, 0 not above, T a tie. RANGE: 0 below, 1 between, 2 above, T a tie.
import { calendar, settlement } from "@closari/core";
import {
  type Case,
  type Dataset,
  type DayBlocks,
  FORMAT,
  type Outcome,
  type TokenDay,
} from "./types.ts";
import { sessionsForWindow, windowEnding } from "./window.ts";

const { SETTLE_DELAY } = settlement;
const T = "TIE_ZONE";
const HOUR = 3_600;
const TICK8 = 50_000_000n; // 0.50, the launch value
const BAND_BPS = 50; // the launch value

/** "101.5" as a price with 8 decimals. */
function price8(usd: string): bigint {
  const [whole = "", part = ""] = usd.split(".");
  return BigInt(whole + part.padEnd(8, "0"));
}
/** A token multiplier with 18 decimals. */
const wad = (s: string): bigint => price8(s) * 10n ** 10n;
/** About 1e8 too large: how the live feeds' opening rounds were scaled (settlement spec §2). */
const misscaled = (usd: string): bigint => price8(usd) * 10n ** 8n;

// ------------------------------------------------------------------ the shape of a plan

type Planted = {
  phase: bigint;
  at: number;
  answer: bigint;
  /** When the price was observed, if not 12 s before the write (the live feeds' median). */
  seen?: number;
  /** `close`: by hand, this is the day's close round. `ref`: this is the feed's latest round when the next day is listed.
   *  A day without a `ref` leaves its close round as the latest one. */
  mark?: "close" | "ref";
};
const round = (phase: number, at: number, usd: string | bigint, more: Partial<Planted> = {}) => ({
  phase: BigInt(phase),
  at,
  answer: typeof usd === "bigint" ? usd : price8(usd),
  ...more,
});
const close = (phase: number, at: number, usd: string | bigint, more: Partial<Planted> = {}) =>
  round(phase, at, usd, { ...more, mark: "close" });
const ref = (phase: number, at: number, usd: string) => round(phase, at, usd, { mark: "ref" });

type Day = {
  iso: string;
  plants: string[];
  /** The reference in dollars. */
  ref: string;
  strikes: string;
  /** The rounds near this day's bell, in the order they are written. */
  rounds: Planted[];
  /** The feed has written nothing since the previous day's close round, which is this day's close round too. */
  silent?: true;
  /** CloseResult.price8 when it is not the close round's answer. */
  stored?: 0n;
} & ({ above: Outcome[]; range: Outcome } | { dayVoid: settlement.VoidReasonName });
/** A session on which the ticker got no markets: the one before the window, an early close, a missed day, or a day whose
 *  listing the factory refuses. */
type Idle = {
  iso: string;
  rounds: Planted[];
  strikes?: undefined;
  refused?: string;
  plants?: string[];
};

type TokenChange = { day: string; at: number } & (
  | { multiplier: string; effectiveAt: number }
  | { paused: boolean }
);
type Plan = {
  ticker: string;
  /** Phase 1 opened long before the window. Its opening round is kept, and the ids then jump to `nextRound`. */
  launchUsd: string;
  nextRound: bigint;
  /** The earliest round of the dataset. */
  startUsd: string;
  multiplier: string;
  /** `at` and `effectiveAt` in seconds from the bell of `day`. */
  changes: TokenChange[];
  /** Every session from the one before the window to its end. */
  days: (Day | Idle)[];
};

// ------------------------------------------------------------------ when days are listed

/** Listings come 6 minutes after the previous session's bell: the earliest settlement is 301 s after it. */
const LISTED_AFTER = 360;
/** Four listings wait. For three of them a keeper would have to; the last one is simply late. */
const LATE_LISTINGS: Record<string, number> = {
  "2026-11-24": 15_000, // SYNB's Nov 23 ends through voidExpired (from 7,201), SYNC's step lands at 14,400
  "2026-11-25": 7_500, // SYNB's token is paused until 3,000 after the Nov 24 bell
  "2026-12-02": 7_500, // SYNB's change of Dec 1 takes effect at 3,600
  "2026-12-04": 57_600, // 08:00 the next morning, after SYNB's overnight move
};

// ------------------------------------------------------------------ SYNA: the bell, the bands, the heartbeat

const SYNA: Plan = {
  ticker: "SYNA",
  launchUsd: "96.40",
  nextRound: 1_201n,
  startUsd: "98.90",
  multiplier: "1",
  changes: [],
  days: [
    { iso: "2026-11-16", rounds: [ref(1, -1_200, "100")] },
    {
      // Nothing was listed before: the reference is the feed's latest round, 100.
      // The last round is written 7 s before the bell. The one before it, 101.20, would tie 101.5 (100.9950 to 102.0101).
      // 100.60 is above 98.5's band (to 98.9950) and below 101.5's: no tie.
      iso: "2026-11-17",
      plants: ["listing-without-an-earlier-close", "round-seconds-before-the-bell"],
      ref: "100",
      strikes: "95 97 98.5 101.5 103 105",
      rounds: [round(1, -5_400, "101.20"), close(1, -7, "100.60"), round(1, 1_500, "100.05")],
      above: [1, 1, 1, 0, 0, 0],
      range: 1,
    },
    {
      // 95.57 > 95.5, 97.582 > 97.5, 99.091 > 99, 102.109 > 102, 103.618 > 103.5, 105.63 > 105.5.
      // 99.45 is observed 9 s before the bell but written 4 s after it, so it does not count. It would tie 99
      // (98.5075 to 99.4975). The close is 100, above 99's band and below 102's (from 101.4925).
      iso: "2026-11-18",
      plants: ["round-seconds-after-the-bell"],
      ref: "100.60",
      strikes: "95.5 97.5 99 102 103.5 105.5",
      rounds: [close(1, -2_400, "100"), round(1, 4, "99.45", { seen: -9 }), ref(1, 240, "100")],
      above: [1, 1, 1, 0, 0, 0],
      range: 1,
    },
    {
      // The latest round at the listing is the one written 240 s after the Nov 18 bell, 100, not that day's close round.
      // So the strikes of Nov 17. The round written in the very second of the bell counts: 101.80 ties
      // 101.5 (100.9950 to 102.0101), strike and upper edge. The round before it, 102.30, lies between the bands of
      // 101.5 and 103 (from 102.4876) and would decide every market.
      iso: "2026-11-19",
      plants: [
        "reference-written-after-the-bell-before",
        "round-at-the-bell",
        "tie-strike-plus-150",
        "tie-range-upper-edge",
      ],
      ref: "100",
      strikes: "95 97 98.5 101.5 103 105",
      rounds: [round(1, -1_500, "102.30"), close(1, 0, "101.80"), round(1, 900, "101.25")],
      above: [1, 1, 1, T, 0, 0],
      range: T,
    },
    {
      // 96.71 > 96.5, 98.746 > 98.5, 100.273 > 100.5, 103.327 > 103.5, 104.854 > 105, 106.89 > 107.
      // 100.5 / 1.005 = 100 exactly: the price sits on the lower end of 100.5's band, which is included.
      // 0.50 x 10,000 = 50 x 100. It is above 98.5's band (to 98.9950).
      iso: "2026-11-20",
      plants: ["tie-strike-minus-150", "tie-range-lower-edge", "tie-at-the-band-boundary"],
      ref: "101.80",
      strikes: "96.5 98.5 100.5 103.5 105 107",
      rounds: [round(1, -9_000, "100.70"), close(1, -3_100, "100"), round(1, 2_000, "100.55")],
      above: [1, 1, T, 0, 0, 0],
      range: T,
    },
    {
      // Reference 100. One unit below the band of 101.5: with E = 10,150,000,000 and S = 10,099,502,487,
      // (E - S) x 10,000 = 504,975,130,000 is more than 50 x S = 504,975,124,350. For S + 1 it is
      // 504,975,120,000 against 504,975,124,400, a tie. So every market is decided.
      iso: "2026-11-23",
      plants: ["one-unit-below-the-band"],
      ref: "100",
      strikes: "95 97 98.5 101.5 103 105",
      rounds: [round(1, -7_200, "100.45"), close(1, -1_900, "100.99502487"), ref(1, 700, "100.40")],
      above: [1, 1, 1, 0, 0, 0],
      range: 1,
    },
    {
      // Listed 15,000 s after the Nov 23 bell: the latest round is 100.40 by then, not the close of 100.99502487.
      // 95.38 > 95.5, 97.388 > 97.5, 98.894 > 99, 101.906 > 102, 103.412 > 103.5, 105.42 > 105.5.
      // 97.80 ties 97.5 (97.0149 to 97.9899), a strike that is not a range edge. It is above 95.5's band (to 95.9799) and
      // below 99's (from 98.5075). The next round comes only after Nov 25 is listed.
      iso: "2026-11-24",
      plants: ["reference-written-after-the-bell-before", "tie-strike-minus-300"],
      ref: "100.40",
      strikes: "95.5 97.5 99 102 103.5 105.5",
      rounds: [round(1, -8_000, "98.35"), close(1, -2_700, "97.80"), round(1, 8_200, "98.30")],
      above: [1, T, 0, 0, 0, 0],
      range: 0,
    },
    {
      // 92.91 > 93, 94.866 > 95, 96.333 > 96.5, 99.267 > 99.5, 100.734 > 100.5, 102.69 > 102.5.
      // 100 sits on two included ends at once: 99.5 / 0.995 = 100 and 100.5 / 1.005 = 100. Both strikes tie, and 99.5
      // is the upper range edge. It is above 96.5's band (to 96.9849) and below 102.5's (from 101.9900).
      iso: "2026-11-25",
      plants: [
        "tie-strike-plus-150",
        "tie-strike-plus-300",
        "tie-range-upper-edge",
        "tie-at-the-band-boundary",
      ],
      ref: "97.80",
      strikes: "93 95 96.5 99.5 100.5 102.5",
      rounds: [round(1, -6_300, "99.45"), close(1, -2_200, "100"), round(1, 1_300, "100.55")],
      above: [1, 1, 1, T, T, 0],
      range: T,
    },
    // The early close is not listed. The feed's latest round 6 minutes after its bell:
    { iso: "2026-11-27", rounds: [ref(1, -1_200, "100.30")] },
    {
      // Nov 27 closed early and was not listed: 100.30 is the latest round, and no close bounds it.
      // 95.285 > 95.5, 97.291 > 97.5, 98.7955 > 99, 101.8045 > 102, 103.309 > 103.5, 105.315 > 105.5.
      // 105.30 ties 105.5 (104.9751 to 106.0302) and is above 103.5's band (to 104.0201).
      iso: "2026-11-30",
      plants: ["reference-after-an-early-close", "tie-strike-plus-500"],
      ref: "100.30",
      strikes: "95.5 97.5 99 102 103.5 105.5",
      rounds: [round(1, -5_000, "104.75"), close(1, -1_250, "105.30"), round(1, 800, "104.70")],
      above: [1, 1, 1, 1, 1, T],
      range: 2,
    },
    {
      // 100.035 > 100, 102.141 > 102, 103.7205 > 103.5, 106.8795 > 107, 108.459 > 108.5, 110.565 > 110.5.
      // 99.80 ties 100 (99.5025 to 100.5025) and is below 102's band (from 101.4925).
      // The feed then falls silent until after the bell of Dec 2.
      iso: "2026-12-01",
      plants: ["tie-strike-minus-500"],
      ref: "105.30",
      strikes: "100 102 103.5 107 108.5 110.5",
      rounds: [round(1, -4_400, "100.35"), close(1, -900, "99.80")],
      above: [T, 0, 0, 0, 0, 0],
      range: 0,
    },
    {
      // 94.81 > 95, 96.806 > 97, 98.303 > 98.5, 101.297 > 101.5, 102.794 > 103, 104.79 > 105.
      // The close round is still yesterday's, 900 s before that bell: 86,400 + 900 = 87,300 s old. That is the limit,
      // and not over it. 99.80 is above 98.5's band (to 98.9950) and below 101.5's (from 100.9950).
      // The feed speaks again 200 s after the bell. Without that round Dec 3 could not be listed: at 360 the old one is
      // 87,660 s old, over the same limit.
      iso: "2026-12-02",
      plants: ["oldest-round-that-is-not-stale"],
      ref: "99.80",
      strikes: "95 97 98.5 101.5 103 105",
      silent: true,
      rounds: [ref(1, 200, "100.10")],
      above: [1, 1, 1, 0, 0, 0],
      range: 1,
    },
    {
      // 95.095 > 95, 97.097 > 97, 98.5985 > 98.5, 101.6015 > 101.5, 103.103 > 103, 105.105 > 105.
      // The upper end of 101.5's band in whole units: with E = 10,150,000,000 and
      // S = 10,201,005,025, (S - E) x 10,000 = 510,050,250,000 is at most 50 x S = 510,050,251,250, a tie. For S + 1 it
      // is 510,050,260,000 against 510,050,251,300. Below 103's band (from 102.4876).
      // The feed then falls silent until after the settlement of Dec 4.
      iso: "2026-12-03",
      plants: [
        "reference-written-after-the-bell-before",
        "tie-strike-plus-150",
        "tie-range-upper-edge",
        "tie-at-the-band-boundary",
      ],
      ref: "100.10",
      strikes: "95 97 98.5 101.5 103 105",
      rounds: [round(1, -6_600, "101.45"), close(1, -901, "102.01005025")],
      above: [1, 1, 1, T, 0, 0],
      range: T,
    },
    {
      // 96.9095 > 97, 98.9497 > 99, 100.4799 > 100.5, 103.5402 > 103.5, 105.0704 > 105, 107.1106 > 107.
      // At the late listing the round is 58,501 s old, which is still fresh.
      // Yesterday's round, 901 s before that bell, is 87,301 s old: one second over the limit. The price is stored.
      iso: "2026-12-04",
      plants: ["stale-feed"],
      ref: "102.01005025",
      strikes: "97 99 100.5 103.5 105 107",
      silent: true,
      rounds: [round(1, 2_500, "101.40")],
      dayVoid: "STALE",
    },
  ],
};

// ------------------------------------------------------------------ SYNB: phases, and references after void days

const SYNB: Plan = {
  ticker: "SYNB",
  launchUsd: "231.75",
  nextRound: 2_350n,
  startUsd: "247.10",
  multiplier: "1",
  changes: [
    // Announced after Nov 24 was listed, over before Nov 25 is.
    { day: "2026-11-24", at: 120, paused: true },
    { day: "2026-11-24", at: 3_000, paused: false },
    // Announced on Dec 1 after it was listed, in effect one hour after the bell.
    { day: "2026-12-01", at: -7_200, multiplier: "1.004", effectiveAt: HOUR },
  ],
  days: [
    // Written after the bell, before the listing at 360.
    { iso: "2026-11-16", rounds: [ref(1, 210, "250")] },
    {
      // 237.5, 242.5, 246.25 > 246.5 and 253.75 > 254 (halves of a tick go up), 257.5, 262.5.
      // 251 is above 246.5's band (to 247.7387) and below 254's (from 252.7363).
      iso: "2026-11-17",
      plants: ["listing-without-an-earlier-close", "half-tick-strikes-round-up"],
      ref: "250",
      strikes: "237.5 242.5 246.5 254 257.5 262.5",
      rounds: [round(1, -7_900, "249.70"), close(1, -3_300, "251"), round(1, 950, "252.30")],
      above: [1, 1, 1, 0, 0, 0],
      range: 1,
    },
    {
      // 238.45 > 238.5, 243.47 > 243.5, 247.235 > 247, 254.765 > 255, 258.53 > 258.5, 263.55 > 263.5.
      // Phase 2 opens 45 s after the bell, so the close is the last round of phase 1 at or before the bell: 252, above
      // 247's band (to 248.2412) and below 255's (from 253.7313). Phase 1's next round is after the bell too.
      // Phase 2's 254 would tie 255.
      iso: "2026-11-18",
      plants: ["phase-change-after-the-bell"],
      ref: "251",
      strikes: "238.5 243.5 247 255 258.5 263.5",
      rounds: [close(1, -1_500, "252"), round(1, 20, "253.30"), ref(2, 45, "254")],
      above: [1, 1, 1, 0, 0, 0],
      range: 1,
    },
    {
      // The latest round at the listing is phase 2's opening round, 254. Not the close of 252, from phase 1.
      // 241.3 > 241.5, 246.38 > 246.5, 250.19 > 250, 257.81 > 258, 261.62 > 261.5, 266.7 > 266.5.
      // Phase 3 opens two hours before the bell with a mis-scaled round, then a right one. The old aggregator goes on:
      // its 257.10, 10 minutes before the bell, is the newest round and would tie 258 (from 256.7164). It does not
      // count, because the newest phase holds a round before the bell: its last one is 254, above 250's band
      // (to 251.2563) and below 258's.
      iso: "2026-11-19",
      plants: ["reference-from-a-new-phase", "phase-change-before-the-bell"],
      ref: "254",
      strikes: "241.5 246.5 250 258 261.5 266.5",
      rounds: [
        round(2, -12_000, "253.20"),
        round(3, -7_200, misscaled("253.50")),
        round(3, -6_900, "253.50"),
        close(3, -3_000, "254"),
        round(2, -600, "257.10"),
        round(3, 750, "254.60"),
      ],
      above: [1, 1, 1, 0, 0, 0],
      range: 1,
    },
    {
      // Phase 3's last round, 254, is the reference: the old aggregator's newer 257.10 is not in the current phase.
      // 241.3 > 241.5, 246.38 > 246.5, 250.19 > 250, 257.81 > 258, 261.62 > 261.5, 266.7 > 266.5.
      // Phase 4 opens 2 minutes before the bell, 1e8 too large, and is put right only after the bell. The close round is
      // that opening round. It fits int64 (2.546e18 of 9.22e18), so it is stored, and it is far above twice the
      // reference: BAD_PRICE.
      iso: "2026-11-20",
      plants: ["misscaled-opening-round"],
      ref: "254",
      strikes: "241.5 246.5 250 258 261.5 266.5",
      rounds: [
        round(3, -1_800, "254.90"),
        close(4, -120, misscaled("254.60")),
        ref(4, 90, "254.60"),
      ],
      dayVoid: "BAD_PRICE",
    },
    {
      // Phase 4 is right-scaled by the listing: 254.60. Nov 20 is void, so the price it stored, 1e8 too large, does not
      // bound it.
      // 241.87 > 242, 246.962 > 247, 250.781 > 251, 258.419 > 258.5, 262.238 > 262, 267.33 > 267.5.
      // The last round before the bell is in phase 4. Phases 5 and 6 both open after the bell and before the earliest
      // settlement (301), so neither the current phase nor the one before it holds a round at or before the bell.
      // Nobody can settle; the day ends as NO_PRICE.
      iso: "2026-11-23",
      plants: ["reference-after-a-void-day", "no-round-before-the-bell"],
      ref: "254.60",
      strikes: "242 247 251 258.5 262 267.5",
      rounds: [
        round(4, -1_000, "255"),
        round(5, 40, "255.30"),
        round(6, 200, "255.60"),
        ref(6, 9_000, "254.25"),
      ],
      dayVoid: "NO_PRICE",
    },
    {
      // The latest round at the late listing is 254.25. Nov 23 is void and stored no price: no bound.
      // 241.5375 > 241.5, 246.6225 > 246.5, 250.4363 > 250.5, 258.0638 > 258, 261.8775 > 262, 266.9625 > 267.
      // The token is paused 2 minutes after the bell. The settling call reads it: ORACLE_PAUSED. The price is stored.
      iso: "2026-11-24",
      plants: ["reference-after-a-void-day", "oracle-paused-after-the-bell"],
      ref: "254.25",
      strikes: "241.5 246.5 250.5 258 262 267",
      rounds: [round(6, -8_600, "254.70"), close(6, -700, "256"), ref(6, 5_400, "256.80")],
      dayVoid: "ORACLE_PAUSED",
    },
    {
      // The latest round at the late listing is 256.80, not the 256 that Nov 24 stored.
      // 243.96 > 244, 249.096 > 249, 252.948 > 253, 260.652 > 260.5, 264.504 > 264.5, 269.64 > 269.5.
      // 262.10 is above 260.5's band (to 261.8090) and below 264.5's (from 263.1841).
      iso: "2026-11-25",
      plants: ["reference-after-a-void-day"],
      ref: "256.80",
      strikes: "244 249 253 260.5 264.5 269.5",
      rounds: [round(6, -9_400, "260.75"), close(6, -4_100, "262.10"), round(6, 1_700, "260.70")],
      above: [1, 1, 1, 1, 0, 0],
      range: 2,
    },
    { iso: "2026-11-27", rounds: [ref(6, -1_200, "261.40")] },
    {
      // Nov 27 closed early and was not listed: 261.40 is the latest round, and no close bounds it.
      // 248.33 > 248.5, 253.558 > 253.5, 257.479 > 257.5, 265.321 > 265.5, 269.242 > 269, 274.47 > 274.5.
      // 255.80 is above 253.5's band (to 254.7739) and below 257.5's (from 256.2189).
      iso: "2026-11-30",
      plants: ["reference-after-an-early-close"],
      ref: "261.40",
      strikes: "248.5 253.5 257.5 265.5 269 274.5",
      rounds: [round(6, -5_700, "257.15"), close(6, -2_050, "255.80"), round(6, 1_200, "254.45")],
      above: [1, 1, 0, 0, 0, 0],
      range: 0,
    },
    {
      // 243.01 > 243, 248.126 > 248, 251.963 > 252, 259.637 > 259.5, 263.474 > 263.5, 268.59 > 268.5.
      // At the settling call the multiplier is still the old one, but a new one is scheduled for exactly one hour after
      // the bell, the last second that counts: CORP_ACTION. The price is stored.
      iso: "2026-12-01",
      plants: ["corporate-action-within-an-hour-after-the-bell"],
      ref: "255.80",
      strikes: "243 248 252 259.5 263.5 268.5",
      rounds: [round(6, -6_100, "255.60"), close(6, -1_700, "256.90"), ref(6, 4_000, "257.40")],
      dayVoid: "CORP_ACTION",
    },
    {
      // The latest round at the late listing is 257.40, not the 256.90 that Dec 1 stored.
      // 244.53 > 244.5, 249.678 > 249.5, 253.539 > 253.5, 261.261 > 261.5, 265.122 > 265, 270.27 > 270.5.
      // One unit above the band of 253.5: with E = 25,350,000,000 and S = 25,477,386,935, (S - E) x 10,000 =
      // 1,273,869,350,000 is more than 50 x S = 1,273,869,346,750. For S - 1 it is 1,273,869,340,000 against
      // 1,273,869,346,700, a tie. Below 261.5's band (from 260.1990).
      iso: "2026-12-02",
      plants: ["reference-after-a-void-day", "one-unit-above-the-band"],
      ref: "257.40",
      strikes: "244.5 249.5 253.5 261.5 265 270.5",
      rounds: [
        round(6, -7_700, "256.10"),
        close(6, -2_900, "254.77386935"),
        round(6, 1_400, "256.05"),
      ],
      above: [1, 1, 1, 0, 0, 0],
      range: 1,
    },
    {
      // 242.0352 > 242, 247.1307 > 247, 250.9523 > 251, 258.5955 > 258.5, 262.4171 > 262.5, 267.5126 > 267.5.
      // Phase 7 opens in the very second of the bell, so it holds a round at or before the bell: its opening round,
      // 256, is the close. It is above 251's band (to 252.2613) and below 258.5's (from 257.2139). Phase 6's 257.60
      // would tie 258.5. During the night the price falls by 5%, from 256 to 243.20.
      iso: "2026-12-03",
      plants: ["phase-opens-at-the-bell"],
      ref: "254.77386935",
      strikes: "242 247 251 258.5 262.5 267.5",
      rounds: [
        round(6, -1_100, "257.60"),
        close(7, 0, "256"),
        round(7, 1_600, "254.70"),
        ref(7, 52_000, "243.20"),
      ],
      above: [1, 1, 1, 0, 0, 0],
      range: 1,
    },
    {
      // Listed at 08:00 in the morning, after the overnight move: 243.20, not the close of 256.
      // 231.04 > 231, 235.904 > 236, 239.552 > 239.5, 246.848 > 247, 250.496 > 250.5, 255.36 > 255.5.
      // 244.10 is above 239.5's band (to 240.7035) and below 247's (from 245.7711). With strikes from 256 it would be
      // under both range edges.
      iso: "2026-12-04",
      plants: ["late-listing-after-an-overnight-move"],
      ref: "243.20",
      strikes: "231 236 239.5 247 250.5 255.5",
      rounds: [round(7, -5_200, "242.50"), close(7, -1_450, "244.10"), round(7, 1_000, "245.30")],
      above: [1, 1, 1, 0, 0, 0],
      range: 1,
    },
  ],
};

// ------------------------------------------------------------------ SYNC: a split, two steps, a missed and a refused day

const SYNC: Plan = {
  ticker: "SYNC",
  launchUsd: "1084.50",
  nextRound: 877n,
  startUsd: "1187.20",
  multiplier: "1.0125",
  changes: [
    // The 3:1 split: announced in the evening, after Nov 18 was listed; 63,000 s after the Nov 17 bell is 09:30.
    { day: "2026-11-17", at: 10_000, multiplier: "3.0375", effectiveAt: 63_000 },
    // A 2% dividend, 3.0375 x 1.02, announced before the Nov 23 bell, in effect at 20:00.
    { day: "2026-11-23", at: -HOUR, multiplier: "3.09825", effectiveAt: 14_400 },
    // A 0.5% dividend, 3.09825 x 1.005, announced and in effect after Dec 1 was listed at 360.
    { day: "2026-11-30", at: 900, multiplier: "3.11374125", effectiveAt: 1_800 },
  ],
  days: [
    { iso: "2026-11-16", rounds: [ref(1, -2_600, "1200")] },
    {
      // 1140, 1164, 1182, 1218, 1236, 1260. 1206 is above 1182's band (to 1187.9397), below 1218's (from 1211.9403).
      iso: "2026-11-17",
      plants: ["listing-without-an-earlier-close"],
      ref: "1200",
      strikes: "1140 1164 1182 1218 1236 1260",
      rounds: [round(1, -8_300, "1199.40"), close(1, -3_700, "1206"), round(1, 1_850, "1212.30")],
      above: [1, 1, 1, 0, 0, 0],
      range: 1,
    },
    {
      // 1145.7 > 1145.5, 1169.82 > 1170, 1187.91 > 1188, 1224.09 > 1224, 1242.18 > 1242, 1266.3 > 1266.5.
      // The day was listed with 1.0125 and settles with 3.0375: CORP_ACTION. The share price is a third and the
      // multiplier is triple, so the token's price goes on as before; 1212 is stored.
      iso: "2026-11-18",
      plants: ["split-at-the-open"],
      ref: "1206",
      strikes: "1145.5 1170 1188 1224 1242 1266.5",
      rounds: [round(1, -7_000, "1205.40"), close(1, -2_300, "1212"), ref(1, 150, "1218.50")],
      dayVoid: "CORP_ACTION",
    },
    {
      // The latest round at the listing is 1218.50. Not the 1212 of the split day, and no price is multiplied by 3.
      // 1157.575 > 1157.5, 1181.945 > 1182, 1200.2225 > 1200, 1236.7775 > 1237, 1255.055 > 1255, 1279.425 > 1279.5.
      // 1224 is above 1200's band (to 1206.0302) and below 1237's (from 1230.8458).
      iso: "2026-11-19",
      plants: ["reference-after-the-split"],
      ref: "1218.50",
      strikes: "1157.5 1182 1200 1237 1255 1279.5",
      rounds: [round(1, -6_800, "1217.60"), close(1, -2_000, "1224"), round(1, 1_050, "1230.40")],
      above: [1, 1, 1, 0, 0, 0],
      range: 1,
    },
    // Missed: nobody lists SYNC on this day, and the token rises 5% over it, from the close of 1224 to 1285.20.
    {
      iso: "2026-11-20",
      rounds: [round(1, -7_500, "1262.30"), round(1, -2_750, "1279.60"), ref(1, 250, "1285.20")],
    },
    {
      // Nov 20 was missed: the latest round is 1285.20, with the 5% in it. Not the close of Nov 19, 1224.
      // 1220.94 > 1221, 1246.644 > 1246.5, 1265.922 > 1266, 1304.478 > 1304.5, 1323.756 > 1324, 1349.46 > 1349.5.
      // 1256 is above 1246.5's band (to 1252.7638) and below 1266's (from 1259.7015): under both range edges. With
      // strikes from 1224 the upper edge would be 1242.5, and the same price above both.
      // A new multiplier is scheduled, but for four hours after the bell: later than the hour that counts, so the day
      // settles. At 20:00 the step takes effect. The share went ex on another day, so the token's price jumps by the
      // 2%, to 1281.12, and the next round, 1279, has the jump and a small move in it.
      iso: "2026-11-23",
      plants: ["reference-after-a-missed-day", "change-later-than-an-hour-after-the-bell"],
      ref: "1285.20",
      strikes: "1221 1246.5 1266 1304.5 1324 1349.5",
      rounds: [round(1, -4_700, "1262.40"), close(1, -1_600, "1256"), ref(1, 14_420, "1279")],
      above: [1, 1, 0, 0, 0, 0],
      range: 0,
    },
    {
      // The latest round at the late listing is 1279. Not the close of 1256, which misses the jump, and not
      // 1256 x 1.02 = 1281.12.
      // 1215.05 > 1215, 1240.63 > 1240.5, 1259.815 > 1260, 1298.185 > 1298, 1317.37 > 1317.5, 1342.95 > 1343.
      // 1290 is above 1260's band (to 1266.3317) and below 1298's (from 1291.5423).
      iso: "2026-11-24",
      plants: ["dividend-step-off-the-ex-date"],
      ref: "1279",
      strikes: "1215 1240.5 1260 1298 1317.5 1343",
      rounds: [
        round(1, -6_400, "1283.30"),
        close(1, -2_550, "1290"),
        round(1, 1_150, "1283.40"),
        round(1, 7_200, "128.30"),
        round(1, 8_400, "1283"),
      ],
      above: [1, 1, 1, 0, 0, 0],
      range: 1,
    },
    {
      // Refused. At the late listing the latest round is 128.30, ten times too small and put right only later. It is a
      // price that the scale guard accepts (from 10 to 500,000), but twice 128.30 is less than the close of 1290.
      iso: "2026-11-25",
      plants: ["listing-refused-by-the-close-before"],
      refused: "BadReferencePrice",
      rounds: [round(1, -5_900, "1268.50"), round(1, -2_450, "1262"), round(1, 1_450, "1255.60")],
    },
    { iso: "2026-11-27", rounds: [ref(1, -1_200, "1258")] },
    {
      // Nov 27 closed early and was not listed: 1258 is the latest round, and no close bounds it.
      // 1195.1 > 1195, 1220.26 > 1220.5, 1239.13 > 1239, 1276.87 > 1277, 1295.74 > 1295.5, 1320.9 > 1321.
      // 1260 is above 1239's band (to 1245.2261) and below 1277's (from 1270.6468).
      // The day settles at 301 and Dec 1 is listed at 360, both before the dividend step at 1,800.
      iso: "2026-11-30",
      plants: ["reference-after-an-early-close"],
      ref: "1258",
      strikes: "1195 1220.5 1239 1277 1295.5 1321",
      rounds: [round(1, -5_300, "1253.50"), close(1, -1_850, "1260"), round(1, 2_100, "1266.40")],
      above: [1, 1, 1, 0, 0, 0],
      range: 1,
    },
    {
      // 1197, 1222.2 > 1222, 1241.1 > 1241, 1278.9 > 1279, 1297.8 > 1298, 1323.
      // Listed with 3.09825, settled with 3.11374125: CORP_ACTION. 1266.50 is stored.
      iso: "2026-12-01",
      plants: ["dividend-step-after-listing"],
      ref: "1260",
      strikes: "1197 1222 1241 1279 1298 1323",
      rounds: [round(1, -5_600, "1259.90"), close(1, -2_150, "1266.50"), ref(1, 5_000, "1273")],
      dayVoid: "CORP_ACTION",
    },
    {
      // The latest round at the late listing is 1273, not the 1266.50 that Dec 1 stored.
      // 1209.35 > 1209.5, 1234.81 > 1235, 1253.905 > 1254, 1292.095 > 1292, 1311.19 > 1311, 1336.65 > 1336.5.
      // 1275.50 is above 1254's band (to 1260.3015) and below 1292's (from 1285.5721).
      iso: "2026-12-02",
      plants: ["reference-after-the-dividend-step"],
      ref: "1273",
      strikes: "1209.5 1235 1254 1292 1311 1336.5",
      rounds: [round(1, -6_900, "1282"), close(1, -2_350, "1275.50"), round(1, 1_750, "1269")],
      above: [1, 1, 1, 0, 0, 0],
      range: 1,
    },
    {
      // 1211.725 > 1211.5, 1237.235 > 1237, 1256.3675 > 1256.5, 1294.6325 > 1294.5, 1313.765 > 1314,
      // 1339.275 > 1339.5.
      // Phase 2 opens 4 minutes before the bell, 1e8 too large. 1278.40 so scaled is 1.2784e19, above int64
      // (9.22e18): BAD_PRICE, and nothing can be stored but 0.
      iso: "2026-12-03",
      plants: ["misscaled-opening-round", "price-above-int64"],
      ref: "1275.50",
      strikes: "1211.5 1237 1256.5 1294.5 1314 1339.5",
      rounds: [
        round(1, -2_400, "1277"),
        close(2, -240, misscaled("1278.40")),
        round(2, 95, "1278.40"),
        ref(2, 50_000, "1291.20"),
      ],
      stored: 0n,
      dayVoid: "BAD_PRICE",
    },
    {
      // Listed at 08:00 in the morning: 1291.20. Dec 3 is void and stored no price: no bound.
      // 1226.64 > 1226.5, 1252.464 > 1252.5, 1271.832 > 1272, 1310.568 > 1310.5, 1329.936 > 1330, 1355.76 > 1356.
      // 1283 is above 1272's band (to 1278.3920) and below 1310.5's (from 1303.9801).
      iso: "2026-12-04",
      plants: ["reference-after-a-void-day"],
      ref: "1291.20",
      strikes: "1226.5 1252.5 1272 1310.5 1330 1356",
      rounds: [round(2, -4_900, "1286.50"), close(2, -1_350, "1283"), round(2, 1_250, "1289.50")],
      above: [1, 1, 1, 0, 0, 0],
      range: 1,
    },
  ],
};

// ------------------------------------------------------------------ from the plans to the files

const window = windowEnding("2026-12-04", 12);
const sessions = sessionsForWindow(window);
const roundsFrom = sessions[0]?.openTs as number;
const bellOf = (iso: string): number => calendar.sessionFor(iso)?.closeTs as number;
/** 2026-07-06, 10:00 New York. */
const LAUNCH_TS = 1_783_346_400;

type Point = { updatedAt: number; answer: bigint };

/** Made-up rounds between two planted ones, on a straight line and in steps of at most about 0.6% and six hours. The live
 *  feeds write no rounds from Friday 20:00 to Sunday 20:00 New York time; neither does this. */
function between(a: Point, b: Point): Point[] {
  const weekend = 2 * 86_400;
  let shut = Number.POSITIVE_INFINITY;
  for (let d = Math.floor(a.updatedAt / 86_400); d <= Math.floor(b.updatedAt / 86_400); d++) {
    const friday = new Date(d * 86_400_000).getUTCDay() === 5;
    const evening = friday ? calendar.etToUtcSeconds(calendar.isoOf(d), 20, 0) : 0;
    if (evening > a.updatedAt && evening < b.updatedAt) shut = evening;
  }
  const span = b.updatedAt - a.updatedAt - (shut < b.updatedAt ? weekend : 0);
  const byPrice = Number((settlement.absDiff(a.answer, b.answer) * 1_000n) / (a.answer * 6n));
  const steps = Math.max(byPrice, Math.floor(span / (6 * HOUR))) + 1;
  return Array.from({ length: steps - 1 }, (_, i) => {
    const open = a.updatedAt + Math.floor((span * (i + 1)) / steps);
    return {
      updatedAt: open < shut ? open : open + weekend,
      answer: a.answer + ((b.answer - a.answer) * BigInt(i + 1)) / BigInt(steps),
    };
  });
}

type Feed = { rounds: settlement.Round[]; closes: Map<string, bigint>; refs: Map<string, bigint> };

/** Numbers the rounds in the order they are written, and notes the ids of the rounds marked by hand. */
function feedOf(plan: Plan): Feed {
  const next = new Map<bigint, bigint>([[1n, plan.nextRound]]);
  const rounds: settlement.Round[] = [
    {
      roundId: settlement.roundIdOf(1n, 1n),
      answer: misscaled(plan.launchUsd),
      startedAt: LAUNCH_TS - 12,
      updatedAt: LAUNCH_TS,
    },
  ];
  const closes = new Map<string, bigint>();
  const refs = new Map<string, bigint>();
  const write = (phase: bigint, p: Point, startedAt = p.updatedAt - 12): bigint => {
    const n = next.get(phase) ?? 1n;
    next.set(phase, n + 1n);
    const roundId = settlement.roundIdOf(phase, n);
    rounds.push({ roundId, answer: p.answer, startedAt, updatedAt: p.updatedAt });
    return roundId;
  };

  let last = { phase: 1n, updatedAt: roundsFrom + 600, answer: price8(plan.startUsd) };
  write(1n, last);
  plan.days.forEach((day, i) => {
    const { iso } = day;
    const silent = day.strikes !== undefined && day.silent;
    if (silent) closes.set(iso, closes.get(plan.days[i - 1]?.iso ?? "") as bigint);
    day.rounds.forEach((r, k) => {
      const now = { phase: r.phase, updatedAt: bellOf(iso) + r.at, answer: r.answer };
      if (k === 0 && !silent) for (const p of between(last, now)) write(last.phase, p);
      const id = write(r.phase, now, r.seen === undefined ? undefined : bellOf(iso) + r.seen);
      if (r.mark === "close") closes.set(iso, id);
      if (r.mark === "ref") refs.set(iso, id);
      last = now;
    });
  });
  rounds.sort((a, b) => (a.roundId < b.roundId ? -1 : 1));
  return { rounds, closes, refs };
}

/** The token's state in a block: a scheduled multiplier takes over at its time, as the token's own reads do. */
function tokenAt(plan: Plan, ts: number): Exclude<TokenDay["listing"], "unknown"> {
  let uiMultiplier = wad(plan.multiplier);
  let next = { to: uiMultiplier, effectiveAt: 0 };
  let oraclePaused = false;
  for (const c of plan.changes) {
    if (bellOf(c.day) + c.at > ts) break;
    if ("paused" in c) oraclePaused = c.paused;
    else {
      uiMultiplier = next.to;
      next = { to: wad(c.multiplier), effectiveAt: bellOf(c.day) + c.effectiveAt };
    }
  }
  if (next.effectiveAt <= ts) uiMultiplier = next.to;
  const effectiveAt = BigInt(next.effectiveAt);
  return { uiMultiplier, newUIMultiplier: next.to, effectiveAt, oraclePaused };
}

/** The expected result as written in the plan; only the ids of the marked rounds are filled in. */
function caseOf(plan: Plan, day: Day, before: string, feed: Feed): Case {
  const strikes8 = day.strikes.split(" ").map((s) => String(price8(s)));
  const voided = "dayVoid" in day;
  const result = voided
    ? { above: strikes8.map(() => day.dayVoid), range: day.dayVoid }
    : { above: day.above, range: day.range };
  const answerOf = (id?: bigint) => feed.rounds.find((r) => r.roundId === id)?.answer;
  const id = feed.closes.get(day.iso);
  if ((id === undefined) !== (voided && day.dayVoid === "NO_PRICE"))
    throw new Error(`${plan.ticker} ${day.iso}: mark one close round, or none for NO_PRICE`);
  const refId = feed.refs.get(before) ?? feed.closes.get(before);
  if (answerOf(refId) !== price8(day.ref))
    throw new Error(`${plan.ticker} ${before}: its last marked round is not ${day.ref}`);
  return {
    ticker: plan.ticker,
    iso: day.iso,
    plants: day.plants,
    expected: {
      reference: { price8: String(price8(day.ref)), roundId: String(refId) },
      close: {
        roundId: String(id ?? 0n),
        price8: String(day.stored ?? answerOf(id) ?? 0n),
        dayVoid: voided ? day.dayVoid : "NONE",
      },
      above: strikes8.map((strike8, i) => ({ strike8, outcome: result.above[i] as Outcome })),
      range: { edges8: strikes8.slice(2, 4), outcome: result.range },
    },
  };
}

export function syntheticDataset(): Dataset {
  const block = (ts: number) => ({ ts, block: ts - roundsFrom });
  const blocks: DayBlocks[] = window.days.map(({ iso, closeTs }) => {
    const previous = sessions[sessions.findIndex((s) => s.iso === iso) - 1]?.closeTs as number;
    return {
      iso,
      listing: block(previous + (LATE_LISTINGS[iso] ?? LISTED_AFTER)),
      settlement: block(closeTs + SETTLE_DELAY + 1),
    };
  });
  const plans = [SYNA, SYNB, SYNC];
  const isListed = (iso: string) => window.days.some((s) => s.iso === iso);
  const feeds = new Map(plans.map((p) => [p, feedOf(p)]));
  const perTicker = <V>(value: (p: Plan) => V): Record<string, V> =>
    Object.fromEntries(plans.map((p) => [p.ticker, value(p)]));
  return {
    manifest: {
      format: FORMAT,
      window: { end: window.end, days: window.days.length, roundsFrom },
      tickers: plans.map(({ ticker }) => ({
        ticker,
        tickPrice8: String(TICK8),
        tieBandBps: BAND_BPS,
      })),
      sources: {
        sessions: "@closari/core calendar",
        chainlink: "made up by apps/replay/src/synthetic.ts; not market data",
        tokens: "made up by apps/replay/src/synthetic.ts",
        blocks: "made up: one block per second from the opening of the earliest session",
      },
      collectorVersion: "synthetic-1",
      rpcKind: "none",
      missed: plans.flatMap((p) =>
        p.days
          .filter((day) => day.strikes === undefined && !day.refused && isListed(day.iso))
          .map(({ iso }) => ({ ticker: p.ticker, iso })),
      ),
      cases: plans.flatMap((p) =>
        p.days.flatMap((day, i): Case[] => {
          if (day.strikes !== undefined)
            return [caseOf(p, day, p.days[i - 1]?.iso ?? "", feeds.get(p) as Feed)];
          const { iso, plants = [], refused } = day;
          return refused ? [{ ticker: p.ticker, iso, plants, expected: { refused } }] : [];
        }),
      ),
    },
    sessions,
    blocks,
    rounds: perTicker((p) => (feeds.get(p) as Feed).rounds),
    tokens: perTicker((p) =>
      blocks
        .filter((b) => p.days.some((x) => x.iso === b.iso && (x.strikes ?? x.refused)))
        .map((b) => ({
          iso: b.iso,
          listing: tokenAt(p, b.listing.ts),
          settlement: tokenAt(p, b.settlement.ts),
        })),
    ),
  };
}
