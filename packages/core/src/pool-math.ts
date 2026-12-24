// What a deposit into HousePool and an instant exit are worth, in the contract's own arithmetic. The API, the site and their
// tests use this one place.
const BPS = 10_000n;
/** HousePool mints this many shares to nobody in the opening deposit, which is the team's. */
export const DEAD_SHARES = 1_000n;
/** A deposit must be worth at least this part of what is paid in, at the value for withdrawals, right after it is made. */
export const MIN_ENTRY_BPS = 9_900n;
/** An exit is protected this far below its quoted value. */
export const EXIT_SLIPPAGE_BPS = 50n;

export type PoolValue = { totalSupply: bigint; navInstant: bigint; navDeposit: bigint };
export type DepositQuote = {
  /** What the pool mints now. */
  shares: bigint;
  /** The least shares that are worth MIN_ENTRY_BPS of `assets` right after the deposit. */
  minShares: bigint;
  /** What `shares` are worth for a withdrawal right after the deposit, before the exit fee. */
  worth: bigint;
  /** False: open trades have stretched the price, and the deposit would lose more than 1% at once. */
  fair: boolean;
};

/** Deposits are priced at the markets' best case (navDeposit) and withdrawals at their worst (navInstant). While trades are
 *  open the two differ, and somebody can widen the gap on purpose just before a deposit. */
export function depositQuote(p: PoolValue, assets: bigint): DepositQuote {
  if (p.totalSupply === 0n) {
    const shares = assets > DEAD_SHARES ? assets - DEAD_SHARES : 0n;
    return {
      shares,
      minShares: shares,
      worth: shares,
      fair: shares * BPS >= assets * MIN_ENTRY_BPS && shares > 0n,
    };
  }
  const shares = p.navDeposit > 0n ? (assets * p.totalSupply) / p.navDeposit : 0n;
  const worth = (shares * (p.navInstant + assets)) / (p.totalSupply + shares);
  // m · (navInstant + assets) / (supply + m) ≥ least, solved for m and rounded up.
  const least = (assets * MIN_ENTRY_BPS + BPS - 1n) / BPS;
  const den = p.navInstant + assets - least;
  const minShares = den > 0n ? (least * p.totalSupply + den - 1n) / den : 0n;
  return { shares, minShares, worth, fair: shares > 0n && minShares > 0n && shares >= minShares };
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
