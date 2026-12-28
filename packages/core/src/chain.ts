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

/** The contracts of the launch that others have to know without asking the chain, as contracts/deployments/8453.json records
 *  them (packages/core/test/chain.test.ts compares). A new deployment has other addresses. */
export const DEPLOYED = {
  factory: "0xCF861E21BFc179Fc1F8bBFed3C20f25f8576A52F",
  pool: "0x3b1f4077688B5990e36C490944020911D1D0E4Ca",
} as const;

/** Where the factory looks for the staking contract, and the hash of its code there, which has the staked token and our timelock
 *  in it. Whoever holds the key of one account can put any contract at that address, so nothing shows staking without this
 *  hash. Null until staking is deployed; `bun run launch:docs` writes it from the record of the deploy. */
export const STAKING = {
  address: "0x73c5cCc0D6b434E12878851Da70f1a67418000e7" as `0x${string}`,
  codeHash: null as `0x${string}` | null,
};

export type LaunchStock = {
  /** As Closari's markets call the stock. */
  ticker: string;
  /** The token's own symbol. It can be changed on the chain, so only the address identifies the token. */
  symbol: string;
  token: `0x${string}`;
  /** Closari's own reader contract for this stock (StockView). The contracts, their events and the API call THIS address the
   *  token: it answers what they ask, from Coinbase's token and its registry. It holds nothing and nobody can buy it. Null
   *  until it is made on the chain; without it a build cannot tell which stock a market is on, and refuses to buy. */
  view: `0x${string}` | null;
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
    view: "0x799cb8482a973a0dc92e114880353549e379B8A5",
    feed: "0x04689a41629776563E6822F76f2e57D148d28513",
  },
  {
    ticker: "TSLA",
    symbol: "TSLAc",
    token: "0xb2000000000000000000001e800a7f5189430cD0",
    view: "0xFb752B5510921F0Fa96A2Ad152E9882B1887635f",
    feed: "0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4",
  },
  {
    ticker: "AMZN",
    symbol: "AMZNc",
    token: "0xb200000000000000000000d9192b6B456483C2E8",
    view: "0xBd73F0e3E671d7C3bB7DB3B576E700FFB8E76E27",
    feed: "0x06A8E4b3aBB3B7543d8396FB2B763d22820cB295",
  },
  {
    ticker: "GOOGL",
    symbol: "GOOGLc",
    token: "0xb2000000000000000000002D0BA3164cc74f58B7",
    view: "0x3876FAca710bF84F5Cb37eCD402475D201E79009",
    feed: "0x5bF49E0ffA937CE2FfF033c739aD7C634c4D34F2",
  },
  {
    ticker: "INTC",
    symbol: "INTCc",
    token: "0xB2000000000000000000004AFF16039bA04bdFBc",
    view: "0xCcaa79Bab833924ABC02D85D3D47475006509A48",
    feed: "0xAB657C39bac0D5886250D70849e2E3E008F2EECB",
  },
  {
    ticker: "MSTR",
    symbol: "MSTRc",
    token: "0xb2000000000000000000004884b426556b92883d",
    view: "0x0E6264CC44881AcA689dD24d005De3891846598B",
    feed: "0xB3cE282CD188b35DA0E38D8Bc7d58e33173D202a",
  },
];

/** The stock behind an address: Coinbase's token or Closari's reader contract for it. */
export function stockOf(
  address: string,
  stocks: readonly LaunchStock[] = LAUNCH_STOCKS,
): LaunchStock | undefined {
  const a = address.toLowerCase();
  return stocks.find((s) => s.token.toLowerCase() === a || s.view?.toLowerCase() === a);
}
/** Whether two addresses stand for the same stock. */
export const sameStock = (
  a: string,
  b: string,
  stocks: readonly LaunchStock[] = LAUNCH_STOCKS,
): boolean => {
  if (a.toLowerCase() === b.toLowerCase()) return true;
  const stock = stockOf(a, stocks);
  return stock !== undefined && stock === stockOf(b, stocks);
};
