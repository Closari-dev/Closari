// The stock behind an address of our contracts. On Base each stock has a small view contract, and the view is "the token" in every
// event and call of ours: it answers the multiplier and the pause. The stock token itself (NVDAc) is behind it. A view cannot be
// bought, held or sold, so whoever sees an address must be told which of the two it is.
import {
  chain,
  leftOut,
  proof,
  stockTokenAllowListAbi,
  stockViewAbi,
  stockViewsAbi,
} from "@closari/core";
import { type Address, getAddress, type PublicClient, parseAbiItem } from "viem";
import { CheckFailure, LIVE_CHAIN_ID } from "./check.ts";

/** The stock token says so itself when its multiplier changes; its view does not. On Base a change can come in the middle of a
 *  session and with nothing scheduled before (NVDAc, block 74313269): `effectiveAt()` stays 0 then, and only this event has the
 *  time. */
export const MULTIPLIER_EVENT = parseAbiItem(
  "event UIMultiplierUpdated(uint256 oldMultiplier, uint256 newMultiplier, uint256 at)",
);

/** What can happen to a stock between a day's listing and its settlement: the registry's pause, and the multiplier, which the
 *  token tells in two events of one transaction. All three as seen on Base (SNDKc's pause, NVDAc's dividend). */
export const STOCK_EVENTS = [
  MULTIPLIER_EVENT,
  parseAbiItem("event MultiplierUpdated(uint256 newMultiplier)"),
  parseAbiItem("event OraclePausedSet(address indexed token, bool paused)"),
] as const;

/** By how much a multiplier has changed, in basis points, rounded up. */
export function changeBps(from: bigint, to: bigint): number {
  if (from === 0n) return Number.MAX_SAFE_INTEGER;
  const diff = to > from ? to - from : from - to;
  return Number((diff * 10_000n + from - 1n) / from);
}

/** Coinbase's registry, where the pause of a stock token stands (contracts/config/chain.8453.json has its code hash). */
export const ORACLE_REGISTRY = getAddress("0x3f3E8cf41cdd3b1D118c16471aB0113DfDDd5CaD");

type Client = Pick<PublicClient, "readContract">;
export type View = { token: Address; registry: Address };

/** What a view says of itself, or null when the address is no view (a local chain lists the token itself). A read that fails for
 *  another reason throws: then nothing is known. */
export async function viewOf(client: Client, address: Address): Promise<View | null> {
  const ask = (functionName: "token" | "registry") =>
    client.readContract({ address, abi: stockViewAbi, functionName });
  try {
    const [token, registry] = await Promise.all([ask("token"), ask("registry")]);
    return { token: getAddress(token), registry: getAddress(registry) };
  } catch (e) {
    if (proof.isRevert(e)) return null;
    throw e;
  }
}
/** The hub that made the views: the allow-list has it as its beacon. A look-alike with the same code can say anything of itself,
 *  but only a view that the hub made stands in the hub's own table. */
async function hubSays(client: Client, allowList: Address, v: View): Promise<Address> {
  const hub = await client.readContract({
    address: allowList,
    abi: stockTokenAllowListAbi,
    functionName: "BEACON",
  });
  return getAddress(
    await client.readContract({
      address: hub,
      abi: stockViewsAbi,
      functionName: "viewOf",
      args: [v.token, v.registry],
    }),
  );
}
export const stockTokenOf = async (client: Client, address: Address): Promise<Address | null> =>
  (await viewOf(client, address))?.token ?? null;

/** An address stands for another stock than it should, or for none that Closari knows. */
export class StockMismatchError extends CheckFailure {
  constructor(what: string) {
    super(`a stock's address is not what it should be: ${what}`);
    this.name = "StockMismatchError";
  }
}

/** The views that core names, once they exist. */
export const launchViews = (
  stocks: readonly chain.LaunchStock[] = chain.LAUNCH_STOCKS,
): { address: Address; ticker: string }[] =>
  stocks.flatMap(({ view, ticker }) => (view ? [{ address: getAddress(view), ticker }] : []));

/** What is wrong with a view on the live chain, or null. The chain cannot prove that a token is the issuer's: only core's list
 *  can, so a stock that is not in it is refused. */
export function stockProblem(
  address: Address,
  view: View | null,
  ticker: string | undefined,
  hubsView: Address | null,
  known: readonly chain.LaunchStock[] = chain.LAUNCH_STOCKS,
): string | null {
  if (!view) return `${address} is no view of a stock token`;
  const { token, registry } = view;
  const stock = known.find((s) => s.token.toLowerCase() === token.toLowerCase());
  if (!stock) return `${address} stands for ${token}, which is not in LAUNCH_STOCKS`;
  if (ticker !== undefined && stock.ticker !== ticker)
    return `${address} is entered as ${ticker} and stands for ${stock.ticker} (${token})`;
  if (registry !== ORACLE_REGISTRY)
    return `${address} reads the pause from ${registry} and not from ${ORACLE_REGISTRY}`;
  if (hubsView !== address)
    return `${address} is not the hub's view of ${stock.ticker} (${hubsView}): somebody else made it`;
  if (stock.view && getAddress(stock.view) !== address)
    return `${address} stands for ${stock.ticker}, whose view is ${stock.view} in LAUNCH_STOCKS`;
  return null;
}

/** Address → stock token for each address, read from the chain. On the live chain every one has to be a view of a stock that core
 *  knows, under its ticker, and no two of the same stock; elsewhere an address without a view behind it is the token itself. */
export async function resolveStocks(
  client: Client,
  chainId: number,
  /** Whose beacon is the hub. */
  allowList: Address,
  named: Iterable<{ address: Address; ticker?: string }>,
  known?: readonly chain.LaunchStock[],
): Promise<Map<Address, Address>> {
  const out = new Map<Address, Address>();
  const problems: string[] = [];
  const entries = [...named];
  const views = await Promise.all(entries.map((e) => viewOf(client, e.address)));
  const live = chainId === LIVE_CHAIN_ID;
  const hubs = await Promise.all(
    views.map((v) => (live && v ? hubSays(client, allowList, v) : null)),
  );
  for (const [i, e] of entries.entries()) {
    const address = getAddress(e.address);
    const view = views[i] ?? null;
    if (live) {
      const problem = stockProblem(address, view, e.ticker, hubs[i] ?? null, known);
      const other = [...out].find(([a, t]) => t === view?.token && a !== address);
      if (problem || other) {
        problems.push(problem ?? `${other?.[0]} and ${address} stand for the same ${view?.token}`);
        continue;
      }
    }
    out.set(address, view?.token ?? address);
  }
  if (problems.length) throw new StockMismatchError(problems.join("; "));
  return out;
}

/** Core's list of days that are left out, for one chain: a chain without a list has none. */
export const leftOutOf = (chainId: number): leftOut.LeftOutLists => ({
  days: leftOut.leftOutDaysOf(chainId),
  open: leftOut.openQuestionsOf(chainId),
});

/** Core's lists name the stock tokens; everything on the chain names the views. `views`: view → stock token. */
export function byView<T extends { token: string }>(
  list: readonly T[],
  views: ReadonlyMap<Address, Address>,
): T[] {
  return list.flatMap((x) => {
    const named = [...views].filter(([, t]) => t.toLowerCase() === x.token.toLowerCase());
    return named.length ? named.map(([view]) => ({ ...x, token: view })) : [x];
  });
}
