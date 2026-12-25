// The chain, the coin and the stocks of Closari's mainnet, in one place. No imports: the site's pages and its build
// configuration load this file on its own (`@closari/core/chain`). Read on the chain on 2026-12-25.

export const BASE = {
  id: 8453,
  name: "Base",
  docsUrl: "https://docs.base.org",
  explorerUrl: "https://basescan.org",
  /** Free and limited in its rate; Base's documentation says that it is not for production. */
  publicRpcUrl: "https://mainnet.base.org",
} as const;

/** The coin that the markets and the pool are paid in. `eip712`: what its DOMAIN_SEPARATOR() is made of, for payments by
 *  signature (EIP-3009) and for permits; packages/core/test/chain.test.ts compares it with the value on the chain. */
export const COIN = {
  symbol: "USDC",
  decimals: 6,
  address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  eip712: { name: "USD Coin", version: "2" },
  domainSeparator: "0x02fa7265e7c5d81118673727957699e4d68f74cd74b7db77da710fe8a2c7834f",
} as const;

export type LaunchStock = {
  /** As Closari's markets call the stock. */
  ticker: string;
  /** The token's own symbol. It can be changed on the chain, so only the address identifies the token. */
  symbol: string;
  token: `0x${string}`;
  /** Chainlink's feed: the share's price times the token's multiplier, 8 decimals. */
  feed: `0x${string}`;
};

/** What the launch lists, in the order shown. The site has no other list: its texts, its market index, its settlement form
 *  and the check of a market's token follow from this one. */
export const LAUNCH_STOCKS: readonly LaunchStock[] = [
  {
    ticker: "NVDA",
    symbol: "NVDAc",
    token: "0xb20000000000000000000078ee7ce2fE4908108C",
    feed: "0x04689a41629776563E6822F76f2e57D148d28513",
  },
  {
    ticker: "TSLA",
    symbol: "TSLAc",
    token: "0xb2000000000000000000001e800a7f5189430cD0",
    feed: "0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4",
  },
  {
    ticker: "PLTR",
    symbol: "PLTRc",
    token: "0xb2000000000000000000007d16372840dF4dAbbe",
    feed: "0xe4A7ae370fbaed5B05F9bA1af56D2B5E10c8A0a5",
  },
];
