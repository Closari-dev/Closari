// A guardian void in public: the reason's exact text, its hash, and the entry for docs/guardian-voids.md. The site promises
// that everybody can check an entry with `cast keccak "<the exact text>"`.
import { calendar } from "@closari/core";
import { type Address, getAddress, type Hex, keccak256, stringToHex } from "viem";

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
