import { getAccount, getBuilder, getPositions } from "./account.ts";
import type { ToolDef } from "./define.ts";
import { getCalendar, getHistory, getMarket, listMarkets, quote } from "./markets.ts";
import { checkAccess, createApiKey, getPool, getStats, getStatus } from "./protocol.ts";
import {
  buildLpClaim,
  buildLpWithdraw,
  buildUnstake,
  getIntentStatus,
  recoveryInfo,
} from "./recovery.ts";
import { getSettlement } from "./settlement.ts";
import { buildClaim, buildTrade, relaySignedTrade } from "./trade.ts";

/** In TOOL_NAMES order (spec §4). */
// biome-ignore lint/suspicious/noExplicitAny: each tool has its own input schema
export const ALL_TOOLS: ToolDef<any>[] = [
  getCalendar,
  listMarkets,
  getMarket,
  quote,
  getHistory,
  buildTrade,
  relaySignedTrade,
  getPositions,
  getAccount,
  buildClaim,
  getIntentStatus,
  buildLpClaim,
  buildLpWithdraw,
  buildUnstake,
  recoveryInfo,
  getSettlement,
  getBuilder,
  getPool,
  getStatus,
  getStats,
  checkAccess,
  createApiKey,
];
