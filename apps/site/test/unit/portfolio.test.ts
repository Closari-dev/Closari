import { describe, expect, test } from "bun:test";
import type { Address } from "viem";
import type { BuilderInfo, PnlRow, Position } from "../../src/live/api/types.ts";
import {
  builderMarkets,
  claimMarkets,
  hasAccruals,
  marketName,
  outcomeLabel,
  pnlTotals,
} from "../../src/live/portfolio.ts";
import builder from "../fixtures/api/builder.json" with { type: "json" };

const M1 = "0x0000000000000000000000000000000000000111" as Address;
const M2 = "0x0000000000000000000000000000000000000112" as Address;
const entry = (market: Address, amount: string) => ({ market, amount });

describe("portfolio", () => {
  test("claimMarkets keeps markets with an amount, each once", () => {
    expect(
      claimMarkets([
        entry(M1, "25000000"),
        entry(M2, "0"),
        entry(M2, "5"),
        entry(M1.toUpperCase().replace("0X", "0x") as Address, "1"),
      ]),
    ).toEqual([M1, M2]);
    expect(claimMarkets([])).toEqual([]);
  });

  test("builderMarkets sends the API's claimable markets, each once", () => {
    const info = builder.data as BuilderInfo;
    expect(builderMarkets(info)).toEqual([info.accruals[0]?.market as Address]);
    const mixed: BuilderInfo = { ...info, claimable: [M1, M2, M1] };
    expect(builderMarkets(mixed)).toEqual([M1, M2]);
    expect(builderMarkets({ ...info, claimable: [] })).toEqual([]);
    expect(builderMarkets(null)).toEqual([]);
    expect(hasAccruals(null)).toBe(false);
    expect(hasAccruals({ ...info, accruals: [] })).toBe(false);
    expect(hasAccruals(info)).toBe(true);
  });

  test("outcomeLabel", () => {
    expect(outcomeLabel("ABOVE", 0)).toBe("No");
    expect(outcomeLabel("ABOVE", 1)).toBe("Yes");
    expect(outcomeLabel("UPDOWN", 0)).toBe("Down");
    expect(outcomeLabel("UPDOWN", 1)).toBe("Up");
    expect(outcomeLabel("RANGE", 2)).toBe("Bucket 3");
  });

  test("marketName reads ticker and date from the account's positions", () => {
    const pos = (market: Address, ticker: string | null) =>
      ({ market, ticker, date: "2026-11-24" }) as Position;
    expect(marketName(M1, [pos(M1, "NVDA")])).toBe("NVDA 2026-11-24");
    expect(marketName(M1, [pos(M1, null)])).toBe("0x0000…0111 2026-11-24");
    expect(marketName(M2, [pos(M1, "NVDA")])).toBe("0x0000…0112");
  });

  test("pnlTotals sums the columns; the result only where final", () => {
    const row = (paid: string, result: string | null, basis: PnlRow["basis"]): PnlRow => ({
      market: M1,
      paid,
      received: "1",
      claimed: "2",
      claimStatus: null,
      result,
      basis,
    });
    expect(
      pnlTotals([
        row("10", "-9", "ESTIMATE"),
        row("5", "-3", "FINAL"),
        row("1", "7", "FINAL"),
        row("1", null, "FINAL"),
      ]),
    ).toEqual({ paid: 17n, received: 4n, claimed: 8n, resultAtFinal: 4n });
    expect(pnlTotals([row("10", "5", "ESTIMATE")]).resultAtFinal).toBeNull();
    expect(pnlTotals([])).toEqual({ paid: 0n, received: 0n, claimed: 0n, resultAtFinal: null });
  });
});
