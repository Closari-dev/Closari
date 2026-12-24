// A market's own settings, read from the chain with the site's RPC. The API says which stock, day and strikes stand on
// the screen; before an order is signed or sent they are compared with the market that the order goes to, so that an
// API that lies cannot show one market and have another one bought.
import { calendar, lMSRMarketAbi, marketFactoryAbi, settlement } from "@closari/core";
import type { Address, PublicClient } from "viem";
import assets from "../../../../../contracts/config/assets.4663.json" with { type: "json" };
import type { LiveConfig } from "../config.ts";

/** What identifies a market to a trader; every text of the desk, the ticket and the review follows from it. */
export type Shown = {
  ticker: string;
  date: string;
  kind: string;
  edges8: readonly bigint[];
  outcomes: number;
  haltTs: number;
  /** What a tie, a dividend or a split pays a share of each outcome. */
  openingWad: readonly bigint[];
};
/** The same from the chain; the ticker is null for a stock token that this build does not know. */
export type MarketSettings = Omit<Shown, "ticker"> & { ticker: string | null };
export type ReadSettings = (market: Address) => Promise<MarketSettings>;

/** "unread": the chain gave no answer, or the token is unknown here. It blocks buying, never selling. */
export type MarketCheck = "loading" | "ok" | "differs" | "unread";

export const DIFFERS =
  "This page and the chain do not say the same about this market. Nothing can be bought or sold here.";
export const UNREAD =
  "This market could not be checked on the chain, so it cannot be bought for now. Selling stays open.";
export const CHECKING = "Checking this market on the chain…";

const TICKERS: ReadonlyMap<string, string> = new Map(
  Object.entries(assets.assets).map(([ticker, a]) => [a.token.toLowerCase(), ticker]),
);
const feedAbi = [
  {
    type: "function",
    name: "description",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }],
  },
] as const;

/** Local chains: the mock feed of the day names the stock, "RHNVDA / USD" (DeployLocal). */
async function localTicker(
  reader: PublicClient,
  factory: Address,
  token: Address,
  dayId: number,
): Promise<string | null> {
  const day = await reader.readContract({
    address: factory,
    abi: marketFactoryAbi,
    functionName: "dayInfo",
    args: [token, dayId],
  });
  const name = await reader.readContract({
    address: day.clFeed,
    abi: feedAbi,
    functionName: "description",
  });
  return /^RH([A-Z0-9.]{1,12}) \/ USD$/.exec(name)?.[1] ?? null;
}

/** Reads each market once: its settings never change. A failed read is asked again the next time. */
export function createSettingsReader(
  reader: PublicClient,
  cfg: Pick<LiveConfig, "chainId" | "factory">,
): ReadSettings {
  const cache = new Map<string, Promise<MarketSettings>>();
  const read = async (market: Address): Promise<MarketSettings> => {
    const c = await reader.readContract({
      address: market,
      abi: lMSRMarketAbi,
      functionName: "config",
    });
    const ticker =
      cfg.chainId === 4663
        ? (TICKERS.get(c.token.toLowerCase()) ?? null)
        : await localTicker(reader, cfg.factory, c.token, c.dayId);
    return {
      ticker,
      date: calendar.isoOf(c.dayId),
      kind: settlement.kindName(c.kind),
      edges8: c.edges,
      outcomes: c.n,
      haltTs: Number(c.haltTs),
      openingWad: c.priorWad,
    };
  };
  return (market) => {
    const key = market.toLowerCase();
    const hit = cache.get(key);
    if (hit) return hit;
    const p = read(market);
    p.catch(() => {
      if (cache.get(key) === p) cache.delete(key);
    });
    cache.set(key, p);
    return p;
  };
}

const equal = (a: readonly bigint[], b: readonly bigint[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

export function compareShown(shown: Shown, chain: MarketSettings): "ok" | "differs" | "unread" {
  const same =
    shown.date === chain.date &&
    shown.kind === chain.kind &&
    shown.outcomes === chain.outcomes &&
    shown.haltTs === chain.haltTs &&
    equal(shown.edges8, chain.edges8) &&
    equal(shown.openingWad, chain.openingWad);
  if (!same) return "differs";
  if (chain.ticker === null) return "unread";
  return shown.ticker === chain.ticker ? "ok" : "differs";
}
