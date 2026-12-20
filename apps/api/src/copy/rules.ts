// The settlement rule in plain words (spec §8.1): every market response carries it, with haltTs and the void rule.
export const SETTLEMENT_RULE =
  "Settles on Closari's own settlement price: a Pyth price published at the session close, in stock-token terms, cross-checked against Chainlink. It is not an exchange print.";
export const VOID_RULE =
  "If the settlement price is within its confidence band of an edge or of the open, or no valid price arrives in time, the market is voided and every position is paid at the market's void prices (its 60-minute average before the halt), not at cost.";

const price = (p8: string) => {
  const n = BigInt(p8);
  const whole = n / 100_000_000n;
  const frac = (n % 100_000_000n).toString().padStart(8, "0").slice(0, 2);
  return `${whole}.${frac}`;
};

export function outcomeRule(
  kind: "ABOVE" | "RANGE" | "UPDOWN",
  ticker: string,
  date: string,
  edges8: readonly string[],
): string {
  if (kind === "ABOVE")
    return `Outcome 1 if the ${ticker} settlement price for ${date} is above ${price(edges8[0] ?? "0")}, else outcome 0.`;
  if (kind === "RANGE")
    return `The winning outcome is the number of edges (${edges8.map(price).join(", ")}) below the ${ticker} settlement price for ${date}.`;
  return `Outcome 1 if the ${ticker} settlement price for ${date} is above the session's recorded open, else outcome 0.`;
}

export const haltRule = (haltTs: number) =>
  `Trading halts at ${new Date(haltTs * 1_000).toISOString()}.`;
