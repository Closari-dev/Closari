// Oracle and factory timing (M3 spec §9.1, M1 §4.4). Code constants on chain; the end-to-end test reads them back.
export const OPEN_WINDOW = 7_200;
export const SETTLE_WINDOW = 7_200;
export const IMPROVE_WINDOW = 1_800;
/** listDay refuses at or after closeTs − LIST_CUTOFF (halt 600 s before the close, plus 3,600 s). */
export const LIST_CUTOFF = 4_200;
/** A regular session (09:30–16:00 ET); anything shorter is an early close. */
export const FULL_SESSION = 23_400;
export const CL_FRESH = 900;
export const DAY = 86_400;

export const TierN = { NONE: 0, C: 1, B: 2, A: 3 } as const;
export const State = { Trading: 0, Resolved: 1, Voided: 2 } as const;
export const VoidReason = { NONE: 0, TIE_ZONE: 3, NO_PRICE: 6, NO_OPEN: 7 } as const;

export const utcDay = (ts: number): number => Math.floor(ts / DAY);
export const isEarlyClose = (openTs: number, closeTs: number): boolean =>
  closeTs - openTs < FULL_SESSION;
