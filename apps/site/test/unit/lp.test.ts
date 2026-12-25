import { describe, expect, test } from "bun:test";
import type { Pool } from "../../src/live/api/types.ts";
import {
  heldShares,
  instantRoom,
  lossView,
  NO_HISTORY,
  navPerShareText,
  previewInstant,
  returnLines,
} from "../../src/live/lp.ts";
import pool from "../fixtures/api/pool.json" with { type: "json" };

describe("lp", () => {
  test("previewInstant rounds the gross down and the exit fee up", () => {
    // 100,000 × 3,000,000 / 1,000,000 = 300,000 gross; 0.3% fee = 900.
    expect(previewInstant(100_000n, 3_000_000n, 1_000_000n, 30)).toEqual({
      gross: 300_000n,
      fee: 900n,
      net: 299_100n,
    });
    // gross 333 at 25 bps: 0.8325 → fee 1.
    expect(previewInstant(333n, 1n, 1n, 25)).toEqual({ gross: 333n, fee: 1n, net: 332n });
    expect(previewInstant(1n, 1n, 0n, 25)).toEqual({ gross: 0n, fee: 0n, net: 0n });
  });

  test("instantRoom ranks the queue ahead of instant exits", () => {
    expect(instantRoom(900n, 153n)).toBe(747n);
    expect(instantRoom(100n, 153n)).toBe(0n);
  });

  test("returnLines: past results with their dates, nothing before 7 days of history", () => {
    const r = pool.data.poolReturn as Pool["poolReturn"];
    expect(returnLines(r)).toEqual([
      {
        label: "Since the launch",
        value: "−1.35%",
        span: "2026-10-20 16:00 ET to 2026-11-24 16:00 ET",
        negative: true,
      },
      {
        label: "Last 7 days",
        value: "+0.41%",
        span: "2026-11-17 16:00 ET to 2026-11-24 16:00 ET",
        negative: false,
      },
      {
        label: "Last 30 days",
        value: "−2.10%",
        span: "2026-10-25 18:00 ET to 2026-11-24 16:00 ET",
        negative: true,
      },
    ]);
    expect(returnLines({ ...r, days30: null })[2]?.value).toBe("Less than 30 days of history");
    const none = { ...r, sinceLaunch: null, days7: null, days30: null };
    expect(returnLines(none).map((l) => l.value)).toEqual([NO_HISTORY, NO_HISTORY, NO_HISTORY]);
    expect(returnLines({ ...r, days7: { from: 1, to: 2, bps: 0 } })[1]).toMatchObject({
      value: "0.00%",
      negative: false,
    });
  });

  test("lossView: the newest day's budgets and their share of the pool, rounded up", () => {
    const p = {
      dayLoss: { date: "2026-11-25", markets: 15, budget: "1950000000" },
      freeCash: "5200000000",
      reserved: "1950000000",
    };
    expect(lossView(p)).toEqual({
      date: "2026-11-25",
      markets: 15,
      budget: 1_950_000_000n,
      percent: 28,
    });
    expect(lossView({ ...p, freeCash: "100000000", reserved: "0" })?.percent).toBeNull();
    expect(lossView({ ...p, dayLoss: null })).toBeNull();
  });

  test("navPerShareText", () => {
    expect(navPerShareText("1025510")).toBe("1.025510 USDC");
    expect(navPerShareText(null)).toBe("—");
  });
  test("heldShares prefers the chain, then the API, else unknown", () => {
    expect(heldShares("500000000", 499_000_000n)).toBe(499_000_000n);
    expect(heldShares("500000000", 0n)).toBe(0n);
    expect(heldShares(null, 7n)).toBe(7n);
    expect(heldShares("500000000", null)).toBe(500_000_000n);
    expect(heldShares(undefined, undefined)).toBeNull();
  });
});
