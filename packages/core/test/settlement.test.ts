import { describe, expect, test } from "bun:test";
import { settlement as S } from "../src/index.ts";

const V = S.VoidReason;
const WAD = 10n ** 18n;

describe("price maths (PriceMath.sol)", () => {
  test("to8 shifts by expo + 8 and rounds toward zero", () => {
    expect(S.to8(18_812_000_000n, 9_000_000n, -8)).toEqual({
      price8: 18_812_000_000n,
      conf8: 9_000_000n,
    });
    expect(S.to8(1_881_234_567_890n, 999n, -10)).toEqual({ price8: 18_812_345_678n, conf8: 9n });
    expect(S.to8(-1_999n, 0n, -10)).toEqual({ price8: -19n, conf8: 0n });
    expect(S.to8(5n, 1n, -5)).toEqual({ price8: 5_000n, conf8: 1_000n });
    expect(() => S.to8(1n, 1n, 19)).toThrow(RangeError);
  });
  test("token terms multiply by the snapshot and divide by 1e18, toward zero", () => {
    expect(S.toTokenTerms(10_000_000_000n, WAD)).toBe(10_000_000_000n);
    expect(S.toTokenTerms(10_000_000_001n, WAD / 2n)).toBe(5_000_000_000n);
    expect(S.toTokenTerms(-3n, WAD / 2n)).toBe(-1n);
    expect(S.toTokenTermsConf(7n, WAD / 2n)).toBe(3n);
    expect(S.shareEquivalent8(5_000_000_000n, WAD / 2n)).toBe(10_000_000_000n);
  });
});

describe("rules", () => {
  test("tier windows: close [closeTs − w, closeTs], open [openTs, openTs + w]", () => {
    expect(S.tierWindow("close", 1_000, 3)).toEqual({ lo: 1_000, hi: 1_000 });
    expect(S.tierWindow("close", 1_000, 2)).toEqual({ lo: 995, hi: 1_000 });
    expect(S.tierWindow("close", 1_000, 1)).toEqual({ lo: 940, hi: 1_000 });
    expect(S.tierWindow("open", 1_000, 1)).toEqual({ lo: 1_000, hi: 1_060 });
  });
  test("price voids in share terms: bad price, then confidence over 0.5%", () => {
    expect(S.priceVoid(0n, 0n)).toBe(V.BAD_PRICE);
    expect(S.priceVoid(10_000n, 50n)).toBe(V.NONE);
    expect(S.priceVoid(10_000n, 51n)).toBe(V.CONF_WIDE);
  });
  test("divergence is strictly above 1%", () => {
    expect(S.diverges(10_100n, 10_000n)).toBe(false);
    expect(S.diverges(10_101n, 10_000n)).toBe(true);
    expect(S.diverges(9_899n, 10_000n)).toBe(true);
  });
  test("close from an update: divergence only with a fresh round; frozen voids come from the chain", () => {
    const update = { price: 10_000_000_000n, conf: 1_000_000n, expo: -8 };
    const fresh = { fresh: true, answer8: 10_200_000_000n };
    expect(
      S.closeFromUpdate({ update, wad: WAD, crossCheck: fresh, chainDayVoid: V.NONE }),
    ).toEqual({
      price8: 10_000_000_000n,
      conf8: 1_000_000n,
      dayVoid: V.DIVERGENCE,
    });
    expect(
      S.closeFromUpdate({
        update,
        wad: WAD,
        crossCheck: { ...fresh, fresh: false },
        chainDayVoid: V.NONE,
      }).dayVoid,
    ).toBe(V.NONE);
    expect(
      S.closeFromUpdate({ update, wad: WAD, crossCheck: fresh, chainDayVoid: V.CORP_ACTION })
        .dayVoid,
    ).toBe(V.CORP_ACTION);
    expect(
      S.closeFromUpdate({ update: null, wad: WAD, crossCheck: null, chainDayVoid: V.NO_PRICE })
        .dayVoid,
    ).toBe(V.NO_PRICE);
  });
});

describe("market outcomes (SettlementOracle._settle)", () => {
  const close = (price8: bigint, conf8 = 10n, dayVoid: number = V.NONE) => ({
    price8,
    conf8,
    dayVoid,
  });
  test("ABOVE resolves 1 above the strike, 0 below, and voids in the tie zone", () => {
    expect(S.marketOutcome("ABOVE", [1_000n], close(1_011n), null)).toEqual({
      state: "RESOLVED",
      winner: 1,
      voidReason: null,
    });
    expect(S.marketOutcome("ABOVE", [1_000n], close(989n), null)).toEqual({
      state: "RESOLVED",
      winner: 0,
      voidReason: null,
    });
    expect(S.marketOutcome("ABOVE", [1_000n], close(1_010n), null)).toEqual({
      state: "VOIDED",
      winner: null,
      voidReason: "TIE_ZONE",
    });
  });
  test("RANGE counts the edges below the price; any edge in the band voids", () => {
    const edges = [900n, 1_000n, 1_100n];
    expect(S.marketOutcome("RANGE", edges, close(1_050n), null).winner).toBe(2);
    expect(S.marketOutcome("RANGE", edges, close(850n), null).winner).toBe(0);
    expect(S.marketOutcome("RANGE", edges, close(1_200n), null).winner).toBe(3);
    expect(S.marketOutcome("RANGE", edges, close(1_095n), null).voidReason).toBe("TIE_ZONE");
  });
  test("a day void voids every kind with its reason", () => {
    expect(S.marketOutcome("ABOVE", [1n], close(5n, 0n, V.NO_PRICE), null).voidReason).toBe(
      "NO_PRICE",
    );
    const open = { final: true, dayVoid: V.NONE, price8: 1_000n, conf8: 5n };
    expect(S.marketOutcome("UPDOWN", [], close(5n, 0n, V.DIVERGENCE), open).voidReason).toBe(
      "DIVERGENCE",
    );
  });
  test("UPDOWN: no final open voids NO_OPEN; within both confidences is a tie; else up or down", () => {
    const open = { final: true, dayVoid: V.NONE, price8: 1_000n, conf8: 5n };
    expect(S.marketOutcome("UPDOWN", [], close(1_100n), null).voidReason).toBe("NO_OPEN");
    expect(
      S.marketOutcome("UPDOWN", [], close(1_100n), { ...open, dayVoid: V.NO_OPEN }).voidReason,
    ).toBe("NO_OPEN");
    expect(S.marketOutcome("UPDOWN", [], close(1_015n), open).voidReason).toBe("TIE_ZONE");
    expect(S.marketOutcome("UPDOWN", [], close(1_016n), open)).toEqual({
      state: "RESOLVED",
      winner: 1,
      voidReason: null,
    });
    expect(S.marketOutcome("UPDOWN", [], close(984n), open).winner).toBe(0);
  });
});

describe("enum names", () => {
  test("names follow the Solidity order", () => {
    expect(S.kindName(2)).toBe("UPDOWN");
    expect(S.stateName(1)).toBe("RESOLVED");
    expect(S.tierName(2)).toBe("B");
    expect(S.voidReasonName(9)).toBe("GUARDIAN");
    expect(S.skipReasonName(5)).toBe("UPDOWN_AFTER_OPEN");
    expect(() => S.voidReasonName(10)).toThrow(RangeError);
  });
});

describe("fix round 1", () => {
  const WAD2 = WAD / 2n;
  const upd = { price: 10_000_000_000n, conf: 1_000_000n, expo: -8 };
  test("closeFromUpdate converts to token terms with a non-WAD scale", () => {
    expect(
      S.closeFromUpdate({ update: upd, wad: WAD2, crossCheck: null, chainDayVoid: V.NONE }),
    ).toEqual({
      price8: 5_000_000_000n,
      conf8: 500_000n,
      dayVoid: V.NONE,
    });
  });
  test("BAD_PRICE and CONF_WIDE from the update", () => {
    expect(
      S.closeFromUpdate({
        update: { ...upd, price: 0n },
        wad: WAD,
        crossCheck: null,
        chainDayVoid: V.NONE,
      }).dayVoid,
    ).toBe(V.BAD_PRICE);
    expect(
      S.closeFromUpdate({
        update: { ...upd, conf: 60_000_000n },
        wad: WAD,
        crossCheck: null,
        chainDayVoid: V.NONE,
      }).dayVoid,
    ).toBe(V.CONF_WIDE);
  });
  test("ORACLE_PAUSED comes from the chain", () => {
    expect(
      S.closeFromUpdate({ update: upd, wad: WAD, crossCheck: null, chainDayVoid: V.ORACLE_PAUSED })
        .dayVoid,
    ).toBe(V.ORACLE_PAUSED);
  });
  test("a price void suppresses DIVERGENCE", () => {
    const fresh = { fresh: true, answer8: 20_000_000_000n };
    expect(
      S.closeFromUpdate({
        update: { ...upd, conf: 60_000_000n },
        wad: WAD,
        crossCheck: fresh,
        chainDayVoid: V.NONE,
      }).dayVoid,
    ).toBe(V.CONF_WIDE);
  });
  test("null cross-check with an update present never diverges", () => {
    expect(
      S.closeFromUpdate({ update: upd, wad: WAD, crossCheck: null, chainDayVoid: V.NONE }).dayVoid,
    ).toBe(V.NONE);
  });
  test("a non-positive fresh Chainlink answer never diverges", () => {
    for (const answer8 of [0n, -5n])
      expect(
        S.closeFromUpdate({
          update: upd,
          wad: WAD,
          crossCheck: { fresh: true, answer8 },
          chainDayVoid: V.NONE,
        }).dayVoid,
      ).toBe(V.NONE);
  });
  test("tie band is tested from below the edge as well", () => {
    const c = (p: bigint) => ({ price8: p, conf8: 10n, dayVoid: 0 });
    expect(S.marketOutcome("ABOVE", [1_000n], c(990n), null).voidReason).toBe("TIE_ZONE");
    expect(S.marketOutcome("ABOVE", [1_000n], c(1_010n), null).voidReason).toBe("TIE_ZONE");
    expect(S.marketOutcome("RANGE", [900n, 1_000n], c(905n), null).voidReason).toBe("TIE_ZONE");
    expect(S.marketOutcome("RANGE", [900n, 1_000n], c(890n), null).voidReason).toBe("TIE_ZONE");
  });
  test("tiers outside A, B, C are rejected", () => {
    for (const t of [0, 4, -1]) {
      expect(() => S.tierWidth(t)).toThrow(RangeError);
      expect(() => S.tierWindow("close", 1_000, t)).toThrow(RangeError);
    }
  });
});
