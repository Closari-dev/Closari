// Display helpers (Backend §3.11). Never used for settlement or payouts.
import { shareEquivalent8 } from "./settlement/price-math.ts";

export const DISPLAY_ONLY = "display only";

/** The share-price equivalent of a token-terms price8, labelled display only wherever it is shown. */
export function shareEquivalent(token8: bigint, multiplierSnapshot: bigint): bigint {
  return shareEquivalent8(token8, multiplierSnapshot);
}
