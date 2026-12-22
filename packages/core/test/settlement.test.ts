import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { settlement as S, strikes } from "../src/index.ts";

const V = S.VoidReason;
const C = 1_795_640_400; // Wed 2026-11-25 16:00 ET
const id = (p: bigint, n: bigint) => S.roundIdOf(p, n);
const round = (p: bigint, n: bigint, updatedAt: number, answer = 10_000_000_000n): S.Round => ({
  roundId: id(p, n),
  answer,
  startedAt: updatedAt,
  updatedAt,
});

describe("the settle window (spec §4.3, C31)", () => {
  const ORACLE = join(
    import.meta.dir,
    "..",
    "..",
    "..",
    "contracts",
    "src",
    "SettlementOracle.sol",
  );
  const solidity = (name: string): number => {
    const m = new RegExp(`\\bconstant ${name} = ([\\d_]+);`).exec(readFileSync(ORACLE, "utf8"));
    if (!m?.[1]) throw new Error(`SettlementOracle.sol has no constant ${name}`);
    return Number(m[1].replaceAll("_", ""));
  };
  test("SETTLE_DELAY and SETTLE_WINDOW are the contract's constants", () => {
    expect(S.SETTLE_DELAY).toBe(solidity("SETTLE_DELAY"));
    expect(S.SETTLE_WINDOW).toBe(solidity("SETTLE_WINDOW"));
    expect([S.SETTLE_DELAY, S.SETTLE_WINDOW]).toEqual([300, 7_200]);
  });
});

describe("round ids", () => {
  test("phase in the top 16 bits, aggregator round in the low 64", () => {
    const r = id(3n, 42n);
    expect(r).toBe((3n << 64n) | 42n);
    expect(S.phaseOf(r)).toBe(3n);
    expect(S.aggRoundOf(r)).toBe(42n);
  });
});

describe("close rule (spec §4.1)", () => {
  test("the last round written at or before the bell in the current phase", () => {
    const rs = [round(1n, 1n, C - 600), round(1n, 2n, C - 60), round(1n, 3n, C + 30)];
    expect(S.closeRule(rs, C, 1n)?.roundId).toBe(id(1n, 2n));
  });
  test("a round written exactly at the bell counts; equal updatedAt picks the later round", () => {
    expect(S.closeRule([round(1n, 1n, C - 60), round(1n, 2n, C)], C, 1n)?.roundId).toBe(id(1n, 2n));
    expect(S.closeRule([round(1n, 1n, C - 9), round(1n, 2n, C - 9)], C, 1n)?.roundId).toBe(
      id(1n, 2n),
    );
  });
  test("the previous phase when the current one has nothing at or before the bell", () => {
    const rs = [round(1n, 1n, C - 100), round(1n, 2n, C - 50), round(2n, 1n, C + 10)];
    expect(S.closeRule(rs, C, 2n)?.roundId).toBe(id(1n, 2n));
    expect(S.closeRule([round(1n, 1n, C - 30)], C, 2n)?.roundId).toBe(id(1n, 1n));
  });
  test("the current phase governs once it holds a round before the bell", () => {
    const rs = [round(1n, 1n, C - 900), round(2n, 1n, C - 300)];
    expect(S.closeRule(rs, C, 2n)?.roundId).toBe(id(2n, 1n));
  });
  test("nothing before the bell, or only two phases back: null", () => {
    expect(S.closeRule([round(1n, 1n, C + 5)], C, 1n)).toBeNull();
    expect(S.closeRule([round(1n, 1n, C - 100), round(3n, 1n, C + 20)], C, 3n)).toBeNull();
    expect(S.closeRule([], C, 1n)).toBeNull();
  });
});

describe("guards (spec §4.4, in order)", () => {
  const g = (o: Partial<S.GuardInput> = {}): S.GuardInput => ({
    corpAction: false,
    oraclePaused: false,
    answer: 10_000_000_000n,
    updatedAt: C - 60,
    closeTs: C,
    refPrice8: 10_000_000_000n,
    ...o,
  });
  test("precedence: corporate action, pause, price, staleness, jump", () => {
    expect(S.closeGuards(g())).toBe(V.NONE);
    expect(S.closeGuards(g({ corpAction: true, oraclePaused: true, answer: 0n }))).toBe(
      V.CORP_ACTION,
    );
    expect(S.closeGuards(g({ oraclePaused: true, answer: 0n }))).toBe(V.ORACLE_PAUSED);
    expect(S.closeGuards(g({ answer: 0n, updatedAt: C - 90_000 }))).toBe(V.BAD_PRICE);
    expect(S.closeGuards(g({ updatedAt: C - 87_301, answer: 30_000_000_000n }))).toBe(V.STALE);
  });
  test("price bounds: not positive or above int64 is BAD_PRICE", () => {
    expect(S.closeGuards(g({ answer: -1n }))).toBe(V.BAD_PRICE);
    expect(S.closeGuards(g({ answer: S.INT64_MAX + 1n }))).toBe(V.BAD_PRICE);
  });
  test("staleness boundary: 87,300 s passes, 87,301 s is STALE", () => {
    expect(S.closeGuards(g({ updatedAt: C - 87_300 }))).toBe(V.NONE);
    expect(S.closeGuards(g({ updatedAt: C - 87_301 }))).toBe(V.STALE);
  });
  test("jump boundaries: half and twice the reference pass, beyond is BAD_PRICE", () => {
    expect(S.closeGuards(g({ answer: 5_000_000_000n }))).toBe(V.NONE);
    expect(S.closeGuards(g({ answer: 4_999_999_999n }))).toBe(V.BAD_PRICE);
    expect(S.closeGuards(g({ answer: 20_000_000_000n }))).toBe(V.NONE);
    expect(S.closeGuards(g({ answer: 20_000_000_001n }))).toBe(V.BAD_PRICE);
    expect(S.closeGuards(g({ answer: 10n ** 18n }))).toBe(V.BAD_PRICE); // a 1e8 mis-scaling
  });
  test("price8 keeps any answer that fits int64 and is positive, else 0", () => {
    expect(S.storedPrice8(19_000_000_000n)).toBe(19_000_000_000n);
    expect(S.storedPrice8(0n)).toBe(0n);
    expect(S.storedPrice8(-5n)).toBe(0n);
    expect(S.storedPrice8(S.INT64_MAX)).toBe(S.INT64_MAX);
    expect(S.storedPrice8(S.INT64_MAX + 1n)).toBe(0n);
  });
});

describe("tie band (spec §6.2)", () => {
  const s = 10_000_000_000n;
  test("inclusive at both ends, relative to the settlement price", () => {
    expect(S.tieZone(s, 10_050_000_000n, 50)).toBe(true);
    expect(S.tieZone(s, 10_050_000_001n, 50)).toBe(false);
    expect(S.tieZone(s, 9_950_000_000n, 50)).toBe(true);
    expect(S.tieZone(s, 9_949_999_999n, 50)).toBe(false);
    expect(S.tieZone(s, 9_800_000_000n, 200)).toBe(true);
    expect(S.tieZone(s, 10_025_000_001n, 25)).toBe(false);
  });
  test("tieZoneBounds gives the smallest and largest price that tie an edge", () => {
    const e = 19_100_000_000n;
    const [lo, hi] = S.tieZoneBounds(e, 50);
    expect(S.tieZone(lo, e, 50)).toBe(true);
    expect(S.tieZone(lo - 1n, e, 50)).toBe(false);
    expect(S.tieZone(hi, e, 50)).toBe(true);
    expect(S.tieZone(hi + 1n, e, 50)).toBe(false);
  });
});

describe("market outcomes", () => {
  const close = (price8: bigint, dayVoid: number = V.NONE): S.CloseResult => ({ price8, dayVoid });
  test("ABOVE: 1 above the strike, 0 below, TIE_ZONE inside the band", () => {
    const k = [19_100_000_000n];
    expect(S.marketOutcome("ABOVE", k, close(19_300_000_000n), 50)).toEqual({
      state: "RESOLVED",
      winner: 1,
      voidReason: null,
    });
    expect(S.marketOutcome("ABOVE", k, close(18_900_000_000n), 50).winner).toBe(0);
    expect(S.marketOutcome("ABOVE", k, close(19_150_000_000n), 50)).toEqual({
      state: "VOIDED",
      winner: null,
      voidReason: "TIE_ZONE",
    });
  });
  test("RANGE: the number of edges below the price; any edge in the band voids", () => {
    const e = [18_550_000_000n, 19_100_000_000n];
    expect(S.marketOutcome("RANGE", e, close(18_000_000_000n), 50).winner).toBe(0);
    expect(S.marketOutcome("RANGE", e, close(18_800_000_000n), 50).winner).toBe(1);
    expect(S.marketOutcome("RANGE", e, close(19_500_000_000n), 50).winner).toBe(2);
    expect(S.marketOutcome("RANGE", e, close(18_600_000_000n), 50).voidReason).toBe("TIE_ZONE");
  });
  test("a day void voids every market with its reason; UPDOWN is reserved", () => {
    expect(S.marketOutcome("ABOVE", [1n], close(0n, V.STALE), 50).voidReason).toBe("STALE");
    expect(() => S.marketOutcome("UPDOWN", [], close(1n), 50)).toThrow(RangeError);
  });
});

describe("listing (spec §6.4, §8)", () => {
  test("skip reason 6: an inner RANGE bucket narrower than three bands", () => {
    expect(S.rangeBucketNarrow([18_550_000_000n, 19_100_000_000n], 50)).toBe(false);
    expect(S.rangeBucketNarrow([10_000_000_000n, 10_140_000_000n], 50)).toBe(true);
    expect(S.rangeBucketNarrow([9_850_000_000n, 10_000_000_000n], 50)).toBe(false); // exactly three bands
    expect(S.rangeBucketNarrow([10_000_000_000n], 50)).toBe(false);
  });
  test("listing reference guards: price, then staleness, then scale", () => {
    const t = 50_000_000n;
    const r = (answer: bigint, updatedAt = C - 60) =>
      S.listingReference({ answer, updatedAt, now: C, tickPrice8: t, prevClose8: null });
    expect(r(18_812_000_000n)).toBeNull();
    expect(r(0n)).toBe("BadReferencePrice");
    expect(r(S.INT64_MAX + 1n)).toBe("BadReferencePrice");
    expect(r(18_812_000_000n, C + 1)).toBe("ReferenceStale");
    expect(r(18_812_000_000n, C - 87_300)).toBeNull();
    expect(r(18_812_000_000n, C - 87_301)).toBe("ReferenceStale");
    expect(r(999_999_999n)).toBe("BadReferencePrice");
    expect(r(1_000_000_000n)).toBeNull();
    expect(r(50_000_000_000_000n)).toBeNull();
    expect(r(50_000_000_000_001n)).toBe("BadReferencePrice");
  });
  test("listing reference: the previous close bounds the answer by a factor of 2, inclusive", () => {
    const r = (answer: bigint, prevClose8: bigint | null) =>
      S.listingReference({
        answer,
        updatedAt: C - 60,
        now: C,
        tickPrice8: 50_000_000n,
        prevClose8,
      });
    const close = 19_000_000_001n;
    expect(r(17_000_000_000n, close)).toBeNull(); // a move, never replaced by the close
    expect(r(9_500_000_000n, close)).toBe("BadReferencePrice");
    expect(r(9_500_000_001n, close)).toBeNull();
    expect(r(9_500_000_000n, close - 1n)).toBeNull(); // half of an even close, exactly
    expect(r(38_000_000_002n, close)).toBeNull();
    expect(r(38_000_000_003n, close)).toBe("BadReferencePrice");
    expect(r(38_000_000_003n, null)).toBeNull(); // the day before was not listed or is void
  });
});

describe("enums", () => {
  test("STALE is appended as 10; retired reasons keep their numbers", () => {
    expect(S.VOID_REASONS.length).toBe(11);
    expect(S.voidReasonName(10)).toBe("STALE");
    expect(V.STALE).toBe(10);
    expect([...S.RETIRED_VOID_REASONS].sort()).toEqual(["CONF_WIDE", "DIVERGENCE", "NO_OPEN"]);
    expect(() => S.voidReasonName(11)).toThrow(RangeError);
  });
  test("skip reason 6 is RANGE_BUCKET_NARROW; tiers are gone", () => {
    expect(S.skipReasonName(6)).toBe("RANGE_BUCKET_NARROW");
    expect(S.skipReasonName(5)).toBe("UPDOWN_AFTER_OPEN");
    expect("tierName" in S).toBe(false);
    expect("TIERS" in S).toBe(false);
    expect(S.kindName(2)).toBe("UPDOWN");
  });
});

describe("copy (spec §11.9, §11.5)", () => {
  test("the shared rule text is the spec's paragraph, sentence for sentence", () => {
    expect(S.CLOSE_RULE_TEXT).toBe(
      "Close means Closari's settlement price: the Chainlink price at the bell, accurate to ±0.5%. It is the last Chainlink round for the stock token written at or before 16:00 ET (13:00 on early-close days), in stock-token terms; it is not the exchange's closing print. Trading halts at each market's haltTs, 10 minutes before the bell (15:50 ET on a full day). If no usable round exists, or a strike or range edge lies within 0.5% of the settlement price, the market is voided and every position is paid at the market's void prices (its 60-minute average before the halt), not at cost.",
    );
    expect(S.CLOSE_RULE_TEXT.toLowerCase()).not.toContain("official close");
  });
  test("level sentences and the feed-step note, exactly as the spec words them", () => {
    expect(S.LEVEL_TEXT).toEqual({
      0: "Not checked. Only the settlement event was read; which Chainlink round was used is not checked.",
      1: "Rule-checked. The round in this record is the last Chainlink round written at or before the bell, its guards pass, and every outcome recomputes. This was checked on the record alone.",
      2: "Rule-checked against the chain. The same round and the round after it were read from the Chainlink feed through this site's network connection.",
      3: "Checked at the settlement block. The feed and the token's state were read as they stood when the day settled.",
    });
    expect(S.FEED_STEP_NOTE).toBe(
      "The feed writes a new round when the price moves 0.5%, or once a day. Between rounds the market can move up to that much, which is why a market whose strike is that close is voided instead of decided.",
    );
  });
  test("the launch template (C13)", () => {
    expect(strikes.LAUNCH_STRIKE_BPS).toEqual([-500, -300, -150, 150, 300, 500]);
    expect(strikes.LAUNCH_EDGE_BPS).toEqual([-150, 150]);
  });
});
