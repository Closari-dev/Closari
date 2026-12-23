// What the launch commands write on a screen. Files, records, the chain and an RPC can hold characters that a terminal obeys
// instead of showing: they move the cursor, hide what follows or turn the order of the letters round, and a signer would read
// something else than what is there. Every command prints through here (terminal.test.ts looks for any that does not).
import { safeErrorText } from "@closari/core";

/** Everything without a shape of its own, except the line break and the tab: control, format, private and unassigned. */
const HIDDEN = /[^\P{C}\n\t]|[\p{Zl}\p{Zp}]/gu;
export const clean = (text: string): string => text.replace(HIDDEN, "");
/** For a text that somebody else has written: it cannot start a line of its own. */
export const oneLine = (text: string): string => clean(text.replace(/\s+/g, " ")).trim();

export const say = (line: string): void => console.log(clean(line));
export const complain = (text: string): void => console.error(clean(text));
export const ask = (question: string): string | null => prompt(`${clean(question)}\n>`);

/** What went wrong, never with the RPC URL: viem's own message carries it. The errors of this repository have no short one. */
export function errorText(e: unknown): string {
  const fromChain = typeof e === "object" && e !== null && "shortMessage" in e;
  if (!fromChain && e instanceof Error) return clean(e.message);
  return oneLine(safeErrorText(e));
}
