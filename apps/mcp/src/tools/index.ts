import type { ToolDef } from "./define.ts";
import { getCalendar, getHistory, getMarket, listMarkets, quote } from "./markets.ts";
import { buildClaim, buildTrade, relaySignedTrade } from "./trade.ts";

/** In TOOL_NAMES order (spec §4). Task 6 fills the rest. */
// biome-ignore lint/suspicious/noExplicitAny: each tool has its own input schema
export const ALL_TOOLS: ToolDef<any>[] = [
  getCalendar,
  listMarkets,
  getMarket,
  quote,
  getHistory,
  buildTrade,
  relaySignedTrade,
  buildClaim,
];
