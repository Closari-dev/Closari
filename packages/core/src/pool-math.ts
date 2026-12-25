// What a deposit into HousePool and an instant exit are worth, in the contract's own arithmetic. The API, the site and their
// tests use this one place.
const BPS = 10_000n;
/** HousePool mints this many shares to nobody in the opening deposit, which is the team's. */
export const DEAD_SHARES = 1_000n;
/** What a deposit may cost at once, at the value for withdrawals: by default 1%, and 3% when the depositor agrees to it. In
 *  a pool of 100 USDC one trade of about 1 USDC moves the price that far. */
export const ENTRY_COST_BPS = 100;
export const MAX_ENTRY_COST_BPS = 300;
/** A deposit also gets at least this part of the shares that it would get now: the allowed cost alone would leave a push of
 *  the open markets that much to take, after the quote and before the deposit. */
export const MIN_SHARES_BPS = 9_990n;
/** An exit is protected this far below its quoted value. */
export const EXIT_SLIPPAGE_BPS = 50n;

export type PoolValue = { totalSupply: bigint; navInstant: bigint; navDeposit: bigint };
export type DepositQuote = {
  /** What the pool mints now. */
  shares: bigint;
  /** The least shares to ask for: the larger of the number with which the deposit costs no more than allowed, and
   *  MIN_SHARES_BPS of what it gives now. */
  minShares: bigint;
  /** What `shares` are worth for a withdrawal right after the deposit, before the exit fee. */
  worth: bigint;
  /** `assets` less `worth`, and in bps of `assets`, rounded up. */
  cost: bigint;
  costBps: number;
  /** False: open trades have stretched the price, and the deposit would cost more than allowed. */
  fair: boolean;
};

/** Deposits are priced at the markets' best case (navDeposit) and withdrawals at their worst (navInstant). While trades are
 *  open the two differ, and somebody can widen the gap on purpose just before a deposit. All three figures have to be of one
 *  block, read on the chain: with values of two blocks the least number can be far too low. */
export function depositQuote(
  p: PoolValue,
  assets: bigint,
  maxCostBps: number = ENTRY_COST_BPS,
): DepositQuote {
  const keep = BPS - BigInt(maxCostBps);
  const costOf = (worth: bigint) => {
    const cost = assets > worth ? assets - worth : 0n;
    return { worth, cost, costBps: assets > 0n ? Number((cost * BPS + assets - 1n) / assets) : 0 };
  };
  if (p.totalSupply === 0n) {
    const shares = assets > DEAD_SHARES ? assets - DEAD_SHARES : 0n;
    return {
      shares,
      minShares: shares,
      ...costOf(shares),
      fair: shares * BPS >= assets * keep && shares > 0n,
    };
  }
  const shares = p.navDeposit > 0n ? (assets * p.totalSupply) / p.navDeposit : 0n;
  const worth = (shares * (p.navInstant + assets)) / (p.totalSupply + shares);
  // m · (navInstant + assets) / (supply + m) ≥ least, solved for m and rounded up.
  const least = (assets * keep + BPS - 1n) / BPS;
  const den = p.navInstant + assets - least;
  const byCost = den > 0n ? (least * p.totalSupply + den - 1n) / den : 0n;
  const byShares = (shares * MIN_SHARES_BPS + BPS - 1n) / BPS;
  const minShares = byCost > byShares ? byCost : byShares;
  const fair = shares > 0n && byCost > 0n && shares >= byCost;
  return { shares, minShares, ...costOf(worth), fair };
}

/** What an instant exit pays now, its fee, and the least amount to ask for. */
export function exitQuote(
  p: Pick<PoolValue, "totalSupply" | "navInstant">,
  shares: bigint,
  exitFeeBps: number,
): { assets: bigint; fee: bigint; minAssets: bigint } {
  const gross = p.totalSupply > 0n ? (shares * p.navInstant) / p.totalSupply : 0n;
  const fee = (gross * BigInt(exitFeeBps) + BPS - 1n) / BPS;
  const assets = gross - fee;
  return { assets, fee, minAssets: (assets * (BPS - EXIT_SLIPPAGE_BPS)) / BPS };
}
