// A guardian void in public: the reason's exact text, its hash, and the entry for docs/guardian-voids.md. The site promises
// that everybody can check an entry with `cast keccak "<the exact text>"`.
import { calendar, lMSRMarketAbi, marketFactoryAbi } from "@closari/core";
import {
  type Address,
  decodeFunctionData,
  getAddress,
  type Hex,
  isAddressEqual,
  keccak256,
  type PublicClient,
  stringToHex,
} from "viem";
import type { Addresses } from "./predict.ts";
import { type Known, stockName, type Transaction } from "./words.ts";

/** A market as the chain has it. */
export type VoidMarket = {
  address: Address;
  ticker: string;
  dayId: number;
  /** When its trading ends, in unix seconds. */
  haltTs: bigint;
  /** ILMSRMarket.State.Trading. */
  isOpen: boolean;
};

/**
 * What is wrong with a reason; null when nothing is. A shell or Markdown changes some characters, and `cast keccak` reads a
 * text that starts with 0x as bytes. The published text would then have another hash than the one on the chain.
 */
export function reasonProblem(reason: string): string | null {
  if (reason.trim() === "") return "the reason is empty";
  if (reason !== reason.trim() || / {2}/.test(reason))
    return "the reason has a space too many: at its start, at its end or in a row";
  if (/^0x/i.test(reason)) return "the reason may not start with 0x: it would be hashed as bytes";
  const other = reason.match(/[^A-Za-z0-9 .,:;()'/%+-]/u)?.[0];
  if (other)
    return `the reason may not hold ${JSON.stringify(other)}: only plain letters, digits, spaces and . , : ; ( ) ' / % + -`;
  return reason.length > 500 ? "the reason is longer than 500 characters" : null;
}

export const reasonHash = (reason: string): Hex => keccak256(stringToHex(reason));

/** What speaks against voiding a market at `now`, the time of the chain; null when nothing does. */
export function voidProblem(
  market: VoidMarket | null,
  address: Address,
  now: bigint,
): string | null {
  if (!market) return `${address} is not a market of our factory`;
  if (now >= market.haltTs)
    return `trading in ${address} has ended: the guardian can void a market only before ${iso(market.haltTs)}`;
  return market.isOpen ? null : `${address} is void already`;
}

const iso = (ts: bigint) => new Date(Number(ts) * 1_000).toISOString().replace(".000Z", "Z");

/** What a signer reads about what a file names: is it ours? */
export type Origin = { lines: string[]; faults: string[]; isChecked: boolean };
/**
 * One line for each market that a file voids: the stock and the day as the chain has them. An address alone tells a signer
 * nothing, and a wrong one would end another day's market. `client` is null without an RPC.
 */
export async function voidedMarkets(
  client: Pick<PublicClient, "readContract"> | null,
  { factory }: Pick<Addresses, "factory">,
  known: Pick<Known, "stocks" | "former">,
  calls: readonly Transaction[],
): Promise<Origin> {
  const markets = calls.flatMap(({ to, data }) => {
    if (!isAddressEqual(to, factory)) return [];
    try {
      const { functionName, args } = decodeFunctionData({ abi: marketFactoryAbi, data });
      return functionName === "guardianVoid" ? [getAddress(args[0])] : [];
    } catch {
      return [];
    }
  });
  const found = await Promise.all(
    markets.map(async (address) => {
      const head = `market          ${address}`;
      if (!client) return { line: `${head}, made by our factory: NOT CHECKED`, fault: null };
      const isOurs = await client.readContract({
        ...{ address: factory, abi: marketFactoryAbi, functionName: "isMarket", args: [address] },
      });
      if (!isOurs) return { line: `${head}, made by our factory: NO`, fault: address };
      const { token, dayId } = await client.readContract({
        ...{ address, abi: lMSRMarketAbi, functionName: "config" },
      });
      const stock = stockName(token, known) ?? `UNKNOWN STOCK ${token}`;
      return {
        line: `${head}: ${stock}, trading day ${calendar.isoOf(dayId)}, made by our factory: yes`,
        fault: null,
      };
    }),
  );
  return {
    lines: found.map(({ line }) => line),
    faults: found.flatMap(({ fault }) => fault ?? []),
    isChecked: client !== null || markets.length === 0,
  };
}

/** One line of docs/guardian-voids.md for each market. */
export const voidEntry = (market: VoidMarket, reason: string, now: bigint): string =>
  `- **${iso(now).slice(0, 10)}**: ${market.ticker}, trading day ${calendar.isoOf(market.dayId)}, market ` +
  `\`${getAddress(market.address)}\`. Reason: "${reason}" \`reasonHash\`: \`${reasonHash(reason)}\``;

/**
 * What to do with the file and the entries, in this order. The entry comes last: a void pays the average price and gives the
 * fees back, so whoever hears of it while trading is open buys the cheap side and gains for sure (audit of 2026-12-23). The
 * hash on the chain shows afterwards that the reason was settled before.
 */
export const voidSteps = (
  markets: readonly VoidMarket[],
  reason: string,
  now: bigint,
): string[] => {
  const [earliest = 0n] = markets.map((m) => m.haltTs).sort((a, b) => Number(a - b));
  return [
    `reason          ${reason}`,
    `reasonHash      ${reasonHash(reason)}`,
    "",
    "TELL NOBODY BUT THE SIGNERS BEFORE IT IS EXECUTED: NO COMMIT, NO POST, NO MESSAGE.",
    "Whoever hears of a void while trading is open can take the pool's money with it. Safe's app shows a waiting transaction to",
    "everybody from the first signature on.",
    `1. Get all signers on a call, and only then sign. Sign and execute without a pause, before ${iso(earliest)}, when trading ends.`,
    '2. Directly after it is executed, publish this in docs/guardian-voids.md, in place of "No guardian void so far." if that still stands there:',
    "",
    ...markets.map((m) => voidEntry(m, reason, now)),
  ];
};
