// The contracts' numbers that a launch manifest is checked against, by source file and under their own names.
// launch.test.ts reads each one back from contracts/src, so a constant that changes there fails the test here.
export const CAPS = {
  "lib/Constants.sol": {
    HALT_BEFORE_CLOSE: 600,
    PRIOR_MIN: 20_000_000_000_000_000n,
    MAX_BASE_FEE_BPS: 200,
    MAX_RAMP_BPS: 500,
    MIN_VOL_BPS: 25,
    MAX_VOL_BPS: 2_000,
    MIN_TIE_BAND_BPS: 25,
    MAX_TIE_BAND_BPS: 200,
    B_MIN: 100_000_000n,
    B_MAX: 1_000_000_000_000n,
  },
  "MarketFactory.sol": { MAX_STRIKES: 8, MAX_EDGES: 7, MAX_LISTING_BOUNTY: 5_000_000n },
  "SettlementOracle.sol": { MAX_BOUNTY: 5_000_000n },
  "HousePool.sol": {
    BPS: 10_000,
    MAX_BUDGET_BPS_CAP: 200,
    MAX_RESERVED_BPS_CAP: 5_000,
    EXIT_FEE_BPS_CAP: 100,
  },
  "FeeRouter.sol": { BPS: 10_000, TREASURY_BPS: 1_000, BOUNTY_BPS: 500, BUILDER_BPS: 500 },
} as const;
