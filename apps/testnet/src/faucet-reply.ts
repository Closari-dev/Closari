import type { Hex } from "viem";

/** What the faucet answers when it does not pay: status and text by code. The site has its own words per code. */
const ERRORS = {
  BAD_REQUEST: [400, "Send JSON with an address."],
  BAD_ADDRESS: [400, "That is not an address."],
  ORIGIN: [403, "Test money is given on the site only."],
  REFUSED: [403, "Test money goes to accounts of your own only."],
  ALREADY: [429, "This account or connection already got test money today."],
  TOO_MANY: [429, "Too many requests. Try again in a moment."],
  DAY_FULL: [503, "Today's test money is given out. Come back tomorrow."],
  BUSY: [503, "Many people are asking. Try again in a moment."],
  OFF: [503, "The faucet is off."],
  FAILED: [502, "The test money could not be sent. Try again later."],
} as const satisfies Record<string, readonly [number, string]>;

export type FaucetErrorCode = keyof typeof ERRORS;
export type FaucetPaid = { ethTx: Hex; usdgTx: Hex; ethWei: string; usdgUnits: string };
export type FaucetReply = {
  status: number;
  body: FaucetPaid | { error: { code: FaucetErrorCode; message: string } };
  retryAfter?: number;
};

export function faucetError(code: FaucetErrorCode, retryAfter?: number): FaucetReply {
  const [status, message] = ERRORS[code];
  return {
    status,
    body: { error: { code, message } },
    ...(retryAfter === undefined ? {} : { retryAfter }),
  };
}
