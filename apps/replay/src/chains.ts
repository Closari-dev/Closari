// The chains whose feeds a dataset can come from. A dataset of Robinhood Chain names none in its manifest: it is older
// than this file, and its hash must not change.
import { chain } from "@closari/core";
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

/** The stocks of the launch on Base that core's list does not have yet (decision of 2026-12-26). Token and feed as read on the
 *  chain that day. */
const ADDED: ChainInfo["assets"] = {
  AAPL: {
    token: "0xb200000000000000000000C2e324d24d7eEcd1fb",
    clFeed: "0x787f13dEa48Db0897CbCDD985de77809D837F988",
  },
  AMZN: {
    token: "0xb200000000000000000000d9192b6B456483C2E8",
    clFeed: "0x06A8E4b3aBB3B7543d8396FB2B763d22820cB295",
  },
  GOOGL: {
    token: "0xb2000000000000000000002D0BA3164cc74f58B7",
    clFeed: "0x5bF49E0ffA937CE2FfF033c739aD7C634c4D34F2",
  },
  META: {
    token: "0xb2000000000000000000008bC8786B856E61707C",
    clFeed: "0x6526aE6797A76123638b863AeE4dD27Ba4E4b27D",
  },
};

/** The feeds are Chainlink's proxies: the share's price times the token's multiplier, 8 decimals. An aggregator behind a
 *  proxy answers no contract, so nothing here reads one. */
export const BASE: ChainInfo = {
  id: chain.BASE.id,
  name: chain.BASE.name,
  coin: chain.COIN.symbol,
  publicRpc: chain.BASE.publicRpcUrl,
  blocksPerSecond: 5,
  registry: "0x3f3E8cf41cdd3b1D118c16471aB0113DfDDd5CaD",
  assets: {
    ...ADDED,
    ...Object.fromEntries(
      chain.LAUNCH_STOCKS.map(({ ticker, token, feed }) => [ticker, { token, clFeed: feed }]),
    ),
  },
};

const CHAINS = [ROBINHOOD, BASE];
export const chainOf = (id: number = ROBINHOOD.id): ChainInfo => {
  const found = CHAINS.find((c) => c.id === id);
  if (!found) throw new Error(`no dataset can come from chain ${id}`);
  return found;
};
