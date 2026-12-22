// Shown by GET /v1/geo (spec §8.8). Checked by scripts/checks/check-api-copy.ts.
export const GEO_NOTE =
  "This is a mitigation, not a defence: the contracts cannot be geofenced and anyone can call them directly.";
export const GEO_SCOPE = [
  "trades.build for buys",
  "trades.relay",
  "pool.build for deposits",
] as const;
export const GEO_OPEN =
  "Reads, quotes, sells, claims, pool withdrawals, intent lookups and the stream stay open everywhere: a position can be sold until the market's trading ends and claimed after its result.";
