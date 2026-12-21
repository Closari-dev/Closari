// Oracle and factory timing (Chainlink settlement spec §4.3, M1 §4.4). Code constants on chain.
export const SETTLE_WINDOW = 7_200;
/** listDay refuses at or after closeTs − LIST_CUTOFF (halt 600 s before the close, plus 3,600 s). */
export const LIST_CUTOFF = 4_200;
/** A regular session (09:30–16:00 ET); anything shorter is an early close. */
export const FULL_SESSION = 23_400;
export const DAY = 86_400;

export const State = { Trading: 0, Resolved: 1, Voided: 2 } as const;
export const VoidReason = { NONE: 0, TIE_ZONE: 3, NO_PRICE: 6 } as const;

export const utcDay = (ts: number): number => Math.floor(ts / DAY);
export const isEarlyClose = (openTs: number, closeTs: number): boolean =>
  closeTs - openTs < FULL_SESSION;
