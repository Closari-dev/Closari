// Which day the end-to-end chain lists. "small": the launch, one market a stock on the strike at the listing's price, with
// 3 USDG. "large": the seven markets of the factory's own template with 2,000 USDG each, which the site must go on
// supporting. The real stack runs the launch, the stub the large day (the Playwright configurations say so);
// CLOSARI_E2E_TEMPLATE overrides either.
export const SMALL = process.env.CLOSARI_E2E_TEMPLATE === "small";

/** Order sizes that fit: a launch market has a depth of about 4 shares. */
export const SIZE = SMALL
  ? { buy: "1", tiny: "0.2", sell: "0.5", part: "0.4", rest: "0.6", least: "0.1", other: 100_000n }
  : { buy: "10", tiny: "1", sell: "5", part: "4", rest: "6", least: "1", other: 1_000_000n };

export const base = (shares: string): bigint => BigInt(Math.round(Number(shares) * 1e6));

/** The launch's budget of a market, its relayer's least order, and the deploy settings behind them. */
export const LAUNCH = {
  strikeBps: [0],
  edgeBps: [] as number[],
  budget: 3_000_000n,
  minGross: 250_000n,
  fees: [25, 250],
  limits: [500, 5_000, 25],
  bounties: { close: 20_000n, batch: 10_000n, listing: 10_000n },
} as const;
