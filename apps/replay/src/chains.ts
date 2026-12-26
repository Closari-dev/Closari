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
  /** `tickPrice8`: the step of the strikes, 8 decimals. */
  assets: Record<string, { token: string; clFeed: string; tickPrice8: string }>;
};

export const ROBINHOOD: ChainInfo = {
  id: 4663,
  name: "Robinhood Chain",
  coin: "USDG",
  publicRpc: "https://rpc.mainnet.chain.robinhood.com",
  blocksPerSecond: 20,
  registry: null,
  assets: Object.fromEntries(
    Object.entries(config.assets).map(([ticker, a]) => [
      ticker,
      { ...a, tickPrice8: String(config.tickPrice8) },
    ]),
  ),
};

/** Stocks on Base that core's list does not have yet: AMZN, GOOGL, INTC and MSTR are in the launch (decision of 2026-12-26).
 *  Token and feed as read on the chain that day. */
const ADDED: Record<string, { token: string; clFeed: string }> = {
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
  INTC: {
    token: "0xB2000000000000000000004AFF16039bA04bdFBc",
    clFeed: "0xAB657C39bac0D5886250D70849e2E3E008F2EECB",
  },
  MSTR: {
    token: "0xb2000000000000000000004884b426556b92883d",
    clFeed: "0xB3cE282CD188b35DA0E38D8Bc7d58e33173D202a",
  },
};
/** The step of each stock's strikes on Base. INTC and MSTR cost about 60 dollars: half a step of 0.50 would be nearly as wide as
 *  the tie zone. */
const BASE_TICKS: Record<string, string> = {
  ...{ NVDA: "50000000", TSLA: "50000000", AMZN: "50000000", GOOGL: "50000000" },
  ...{ INTC: "10000000", MSTR: "10000000" },
  ...{ AAPL: "50000000", META: "50000000", PLTR: "50000000" },
};
function withTick([ticker, a]: [string, { token: string; clFeed: string }]) {
  const tickPrice8 = BASE_TICKS[ticker];
  if (tickPrice8 === undefined) throw new Error(`no strike step is set for ${ticker} on Base`);
  return [ticker, { ...a, tickPrice8 }] as const;
}

/** The feeds are Chainlink's proxies: the share's price times the token's multiplier, 8 decimals. An aggregator behind a
 *  proxy answers no contract, so nothing here reads one. */
export const BASE: ChainInfo = {
  id: chain.BASE.id,
  name: chain.BASE.name,
  coin: chain.COIN.symbol,
  publicRpc: chain.BASE.publicRpcUrl,
  blocksPerSecond: 5,
  registry: "0x3f3E8cf41cdd3b1D118c16471aB0113DfDDd5CaD",
  assets: Object.fromEntries(
    Object.entries({
      ...ADDED,
      ...Object.fromEntries(
        chain.LAUNCH_STOCKS.map(({ ticker, token, feed }) => [ticker, { token, clFeed: feed }]),
      ),
    }).map(withTick),
  ),
};

const CHAINS = [ROBINHOOD, BASE];
export const chainOf = (id: number = ROBINHOOD.id): ChainInfo => {
  const found = CHAINS.find((c) => c.id === id);
  if (!found) throw new Error(`no dataset can come from chain ${id}`);
  return found;
};
