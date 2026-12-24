// Shown by GET /v1/geo (spec §8.8). Checked by scripts/checks/check-api-copy.ts.
export const GEO_NOTE =
  "This is a mitigation, not a defence: the contracts cannot be geofenced and anyone can call them directly.";
/** GEO_BLOCKED for the reason noCountry: the caller is not told that their country is on the list. */
export const GEO_NO_COUNTRY =
  "Your country could not be determined, so new positions and pool deposits cannot be made through this API. Exits stay open.";
export const GEO_SCOPE = [
  "trades.build for buys",
  "trades.relay",
  "pool.build for deposits",
] as const;
export const GEO_OPEN =
  "Reads, quotes, sells, claims, pool withdrawals, intent lookups and the stream stay open everywhere: a position can be sold until the market's trading ends and claimed after its result.";
