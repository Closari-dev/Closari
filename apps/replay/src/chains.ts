// The chains whose feeds a dataset can come from. A dataset of Robinhood Chain names none in its manifest: it is older
// than this file, and its hash must not change.
import { chain } from "@closari/core";
import config from "../../../contracts/config/assets.4663.json";
import onBase from "../../../contracts/config/assets.8453.json";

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

/** Token, feed and strike step as the launch configures them: the contracts' own file. A stock without a step is an error,
 *  because a guess would replay other markets than the launch lists. */
export function assetsOf(file: {
  assets: Record<string, { token: string; clFeed: string }>;
  tickPrice8: Record<string, number>;
}): ChainInfo["assets"] {
  return Object.fromEntries(
    Object.entries(file.assets).map(([ticker, a]) => {
      const step = file.tickPrice8[ticker];
      if (step === undefined) throw new Error(`no strike step is configured for ${ticker} on Base`);
      return [ticker, { ...a, tickPrice8: String(step) }];
    }),
  );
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
  assets: assetsOf(onBase),
};

const CHAINS = [ROBINHOOD, BASE];
export const chainOf = (id: number = ROBINHOOD.id): ChainInfo => {
  const found = CHAINS.find((c) => c.id === id);
  if (!found) throw new Error(`no dataset can come from chain ${id}`);
  return found;
};
