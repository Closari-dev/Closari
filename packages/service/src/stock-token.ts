// The stock behind an address of our contracts. On Base each stock has a small view contract, and the view is "the token" in every
// event and call of ours: it answers the multiplier and the pause. The stock token itself (NVDAc) is behind it. A view cannot be
// bought, held or sold, so whoever sees an address must be told which of the two it is.
import { chain, leftOut, proof } from "@closari/core";
import { type Address, getAddress, type PublicClient, parseAbi, parseAbiItem } from "viem";
import { CheckFailure, LIVE_CHAIN_ID } from "./check.ts";

const viewAbi = parseAbi(["function token() view returns (address)"]);

/** The stock token says so itself when its multiplier changes; its view does not. On Base a change can come in the middle of a
 *  session and with nothing scheduled before (NVDAc, block 74313269): `effectiveAt()` stays 0 then, and only this event has the
 *  time. */
export const MULTIPLIER_EVENT = parseAbiItem(
  "event UIMultiplierUpdated(uint256 oldMultiplier, uint256 newMultiplier, uint256 at)",
);

/** By how much a multiplier has changed, in basis points, rounded up. */
export function changeBps(from: bigint, to: bigint): number {
  if (from === 0n) return Number.MAX_SAFE_INTEGER;
  const diff = to > from ? to - from : from - to;
  return Number((diff * 10_000n + from - 1n) / from);
}

/** The stock token behind a view, or null when the address is no view (a local chain lists the token itself). A read that fails
 *  for another reason throws: then nothing is known. */
export async function stockTokenOf(
  client: Pick<PublicClient, "readContract">,
  address: Address,
): Promise<Address | null> {
  try {
    return getAddress(await client.readContract({ address, abi: viewAbi, functionName: "token" }));
  } catch (e) {
    if (proof.isRevert(e)) return null;
    throw e;
  }
}

/** An address stands for another stock than it should, or for none that Closari knows. */
export class StockMismatchError extends CheckFailure {
  constructor(what: string) {
    super(`a stock's address is not what it should be: ${what}`);
    this.name = "StockMismatchError";
  }
}

export type LaunchStock = { ticker: string; token: string };

/** What is wrong with a view on the live chain, or null. The chain cannot prove that a token is the issuer's: only core's list
 *  can, so a stock that is not in it is refused. */
export function stockProblem(
  view: Address,
  token: Address | null,
  ticker: string | undefined,
  known: readonly LaunchStock[] = chain.LAUNCH_STOCKS,
): string | null {
  if (!token) return `${view} is no view of a stock token`;
  const stock = known.find((s) => s.token.toLowerCase() === token.toLowerCase());
  if (!stock) return `${view} stands for ${token}, which is not in LAUNCH_STOCKS`;
  if (ticker !== undefined && stock.ticker !== ticker)
    return `${view} is entered as ${ticker} and stands for ${stock.ticker} (${token})`;
  return null;
}

/** Address → stock token for each address, read from the chain. On the live chain every one has to be a view of a stock that core
 *  knows, under its ticker, and no two of the same stock; elsewhere an address without a view behind it is the token itself. */
export async function resolveStocks(
  client: Pick<PublicClient, "readContract">,
  chainId: number,
  named: Iterable<{ address: Address; ticker?: string }>,
  known?: readonly LaunchStock[],
): Promise<Map<Address, Address>> {
  const out = new Map<Address, Address>();
  const problems: string[] = [];
  const entries = [...named];
  const tokens = await Promise.all(entries.map((e) => stockTokenOf(client, e.address)));
  for (const [i, { address, ticker }] of entries.entries()) {
    const view = getAddress(address);
    const token = tokens[i] ?? null;
    if (chainId === LIVE_CHAIN_ID) {
      const problem = stockProblem(view, token, ticker, known);
      if (problem) {
        problems.push(problem);
        continue;
      }
      const other = [...out].find(([v, t]) => t === token && v !== view);
      if (other) problems.push(`${other[0]} and ${view} stand for the same ${token}`);
    }
    out.set(view, token ?? view);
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
