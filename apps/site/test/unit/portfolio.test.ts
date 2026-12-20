import { describe, expect, test } from "bun:test";
import type { Address } from "viem";
import type { BuilderInfo, ClaimableEntry, PnlRow } from "../../src/live/api/types.ts";
import {
  builderMarkets,
  claimMarkets,
  hasAccruals,
  outcomeLabel,
  pnlTotals,
} from "../../src/live/portfolio.ts";
import builder from "../fixtures/api/builder.json" with { type: "json" };

const M1 = "0x0000000000000000000000000000000000000111" as Address;
const M2 = "0x0000000000000000000000000000000000000112" as Address;
const entry = (market: Address, amount: string, status: ClaimableEntry["status"]) => ({
  market,
  ticker: "NVDA",
  date: "2026-11-24",
  amount,
  status,
});

describe("portfolio", () => {
  test("claimMarkets keeps markets with an amount, deferred included, each once", () => {
    expect(
      claimMarkets([
        entry(M1, "25000000", "claimable"),
        entry(M2, "0", "claimable"),
        entry(M2, "5", "deferred"),
        entry(M1.toUpperCase().replace("0X", "0x") as Address, "1", "claimable"),
      ]),
    ).toEqual([M1, M2]);
    expect(claimMarkets([])).toEqual([]);
  });

  test("builderMarkets sends only claimable, unclaimed accruals", () => {
    const info = builder.data as BuilderInfo;
    expect(builderMarkets(info)).toEqual([info.accruals[0]?.market as Address]);
    const base = info.accruals[0] as BuilderInfo["accruals"][number];
    const mixed: BuilderInfo = {
      builder: info.builder,
      accruals: [
        { ...base, market: M1, claimed: true },
        { ...base, market: M2, claimable: false },
        { ...base, market: M2 },
      ],
    };
    expect(builderMarkets(mixed)).toEqual([M2]);
    expect(builderMarkets(null)).toEqual([]);
    expect(hasAccruals(null)).toBe(false);
    expect(hasAccruals({ builder: info.builder, accruals: [] })).toBe(false);
    expect(hasAccruals(info)).toBe(true);
  });

  test("outcomeLabel", () => {
    expect(outcomeLabel("ABOVE", 0)).toBe("Yes");
    expect(outcomeLabel("ABOVE", 1)).toBe("No");
    expect(outcomeLabel("UPDOWN", 0)).toBe("Up");
    expect(outcomeLabel("UPDOWN", 1)).toBe("Down");
    expect(outcomeLabel("RANGE", 2)).toBe("Bucket 3");
  });

  test("pnlTotals sums the columns; the result only where final", () => {
    const row = (paid: string, resultAtFinal: string | null): PnlRow => ({
      market: M1,
      ticker: "NVDA",
      date: "2026-11-24",
      paid,
      received: "1",
      claimed: "2",
      resultAtFinal,
    });
    expect(pnlTotals([row("10", null), row("5", "-3"), row("1", "7")])).toEqual({
      paid: 16n,
      received: 3n,
      claimed: 6n,
      resultAtFinal: 4n,
    });
    expect(pnlTotals([row("10", null)]).resultAtFinal).toBeNull();
    expect(pnlTotals([])).toEqual({ paid: 0n, received: 0n, claimed: 0n, resultAtFinal: null });
  });
});
