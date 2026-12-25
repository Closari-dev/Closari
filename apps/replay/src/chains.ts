// The chains whose feeds a dataset can come from. A dataset of Robinhood Chain names none in its manifest: it is older
// than this file, and its hash must not change.
import config from "../../../contracts/config/assets.4663.json";

type Address = `0x${string}`;
export type ChainInfo = {
  id: number;
  name: string;
  /** The coin of the markets there. */
  coin: "USDG" | "USDC";
  publicRpc: string;
  /** The most blocks in a second: a search for a block need not look further ahead than this. */
  blocksPerSecond: number;
  /** null: the stock token says itself whether its price feed is paused. Else the registry of the issuer that says it. */
  registry: Address | null;
  assets: Record<string, { token: string; clFeed: string }>;
};

export const ROBINHOOD: ChainInfo = {
  id: 4663,
  name: "Robinhood Chain",
  coin: "USDG",
  publicRpc: "https://rpc.mainnet.chain.robinhood.com",
  blocksPerSecond: 20,
  registry: null,
  assets: config.assets,
};

/** Read on the chain on 2026-12-25. The feeds are Chainlink's proxies: the share's price times the token's multiplier, 8
 *  decimals. An aggregator behind a proxy answers no contract, so nothing here reads one. */
export const BASE: ChainInfo = {
  id: 8453,
  name: "Base",
  coin: "USDC",
  publicRpc: "https://mainnet.base.org",
  blocksPerSecond: 5,
  registry: "0x3f3E8cf41cdd3b1D118c16471aB0113DfDDd5CaD",
  assets: {
    NVDA: {
      token: "0xb20000000000000000000078ee7ce2fE4908108C",
      clFeed: "0x04689a41629776563E6822F76f2e57D148d28513",
    },
    TSLA: {
      token: "0xb2000000000000000000001e800a7f5189430cD0",
      clFeed: "0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4",
    },
    PLTR: {
      token: "0xb2000000000000000000007d16372840dF4dAbbe",
      clFeed: "0xe4A7ae370fbaed5B05F9bA1af56D2B5E10c8A0a5",
    },
  },
};

const CHAINS = [ROBINHOOD, BASE];
export const chainOf = (id: number = ROBINHOOD.id): ChainInfo => {
  const found = CHAINS.find((c) => c.id === id);
  if (!found) throw new Error(`no dataset can come from chain ${id}`);
  return found;
};
