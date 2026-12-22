// The settlement rule in plain words (Chainlink settlement spec §11.9): every market response carries it, with haltTs
// and the void rule. The sentences are @closari/core's, the same ones the MCP server and the site show.
import { settlement } from "@closari/core";

export const SETTLEMENT_RULE: string = settlement.SETTLEMENT_RULE;
export const VOID_RULE: string = settlement.VOID_RULE;
/** §11.9 exactly: the settlement rule, the halt and the void rule in one text. */
export const CLOSE_RULE_TEXT: string = settlement.CLOSE_RULE_TEXT;

const price = (p8: string) => {
  const n = BigInt(p8);
  const whole = n / 100_000_000n;
  const frac = (n % 100_000_000n).toString().padStart(8, "0").slice(0, 2);
  return `${whole}.${frac}`;
};

export function outcomeRule(
  kind: "ABOVE" | "RANGE",
  ticker: string,
  date: string,
  edges8: readonly string[],
): string {
  if (kind === "ABOVE")
    return `Outcome 1 if the ${ticker} settlement price for ${date} is above ${price(edges8[0] ?? "0")}, else outcome 0.`;
  return `The winning outcome is the number of edges (${edges8.map(price).join(", ")}) below the ${ticker} settlement price for ${date}.`;
}

const iso = (ts: number) => new Date(ts * 1_000).toISOString();
/** Both moments of one market: hours lie between the end of its trading and its result. */
export const haltRule = (haltTs: number, closeTs: number) =>
  `Trading ends at ${iso(haltTs)}, when the US market opens on that day. The result follows after the close at ${iso(closeTs)}.`;
