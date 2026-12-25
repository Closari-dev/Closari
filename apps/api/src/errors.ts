import { proof } from "@closari/core";
import type { TRPCError } from "@trpc/server";
import { BaseError, ContractFunctionRevertedError } from "viem";
import { ERROR_MESSAGES } from "./copy/messages.ts";

export const STATUS = {
  BAD_REQUEST: 400,
  BODY_TOO_LARGE: 413,
  NOT_FOUND: 404,
  API_KEY_INVALID: 401,
  STAKE_LINK_INVALID: 400,
  GEO_BLOCKED: 451,
  RATE_LIMITED: 429,
  MARKET_NOT_TRADING: 409,
  MARKET_HALTED: 409,
  CORPORATE_ACTION_STOP: 409,
  SIMULATION_REVERTED: 422,
  INTENT_EXPIRED: 410,
  USDG_MODE_CHANGED: 409,
  SIGNATURE_INVALID: 400,
  RELAY_DISABLED: 503,
  RELAY_ACCOUNT_CAP: 429,
  RELAY_CONNECTION_CAP: 429,
  RELAY_GLOBAL_CAP: 429,
  RELAY_ORDER_TOO_SMALL: 422,
  RELAY_DUPLICATE: 409,
  RELAY_OWNER_CONTRACT: 422,
  RELAY_GAS_LIMIT: 422,
  RELAY_FEE_CAP: 503,
  DEPOSITS_CLOSED: 409,
  DEPOSITS_FROZEN: 409,
  DEPOSIT_CAP_REACHED: 409,
  DEPOSIT_PRICE_STRETCHED: 409,
  DEPOSIT_TOO_SMALL: 422,
  WITHDRAW_REQUEST_TOO_SMALL: 422,
  STREAM_BACKPRESSURE: 1013,
  UPSTREAM_RPC: 502,
  CHAIN_TIME_LATE: 503,
  INDEXER_BEHIND: 503,
  INTERNAL: 500,
} as const;
export type ApiCode = keyof typeof STATUS;

/** tRPC has no 410 or 451: the nearest code, with the API code and HTTP status in error.data (spec adjustment 14). */
type TrpcCode = ConstructorParameters<typeof TRPCError>[0]["code"];
export const TRPC_CODE: Record<ApiCode, TrpcCode> = {
  BAD_REQUEST: "BAD_REQUEST",
  BODY_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  NOT_FOUND: "NOT_FOUND",
  API_KEY_INVALID: "UNAUTHORIZED",
  STAKE_LINK_INVALID: "BAD_REQUEST",
  GEO_BLOCKED: "FORBIDDEN",
  RATE_LIMITED: "TOO_MANY_REQUESTS",
  MARKET_NOT_TRADING: "CONFLICT",
  MARKET_HALTED: "CONFLICT",
  CORPORATE_ACTION_STOP: "CONFLICT",
  SIMULATION_REVERTED: "UNPROCESSABLE_CONTENT",
  INTENT_EXPIRED: "PRECONDITION_FAILED",
  USDG_MODE_CHANGED: "CONFLICT",
  SIGNATURE_INVALID: "BAD_REQUEST",
  RELAY_DISABLED: "SERVICE_UNAVAILABLE",
  RELAY_ACCOUNT_CAP: "TOO_MANY_REQUESTS",
  RELAY_CONNECTION_CAP: "TOO_MANY_REQUESTS",
  RELAY_GLOBAL_CAP: "TOO_MANY_REQUESTS",
  RELAY_ORDER_TOO_SMALL: "UNPROCESSABLE_CONTENT",
  RELAY_DUPLICATE: "CONFLICT",
  RELAY_OWNER_CONTRACT: "UNPROCESSABLE_CONTENT",
  RELAY_GAS_LIMIT: "UNPROCESSABLE_CONTENT",
  RELAY_FEE_CAP: "SERVICE_UNAVAILABLE",
  DEPOSITS_CLOSED: "CONFLICT",
  DEPOSITS_FROZEN: "CONFLICT",
  DEPOSIT_CAP_REACHED: "CONFLICT",
  DEPOSIT_PRICE_STRETCHED: "CONFLICT",
  DEPOSIT_TOO_SMALL: "UNPROCESSABLE_CONTENT",
  WITHDRAW_REQUEST_TOO_SMALL: "UNPROCESSABLE_CONTENT",
  STREAM_BACKPRESSURE: "CLIENT_CLOSED_REQUEST",
  UPSTREAM_RPC: "BAD_GATEWAY",
  CHAIN_TIME_LATE: "SERVICE_UNAVAILABLE",
  INDEXER_BEHIND: "SERVICE_UNAVAILABLE",
  INTERNAL: "INTERNAL_SERVER_ERROR",
};

export class ApiError extends Error {
  constructor(
    readonly code: ApiCode,
    readonly details?: Record<string, unknown>,
    readonly retryAfter?: number,
    /** A fixed text of copy/ that says more than the code's own. */
    message: string = ERROR_MESSAGES[code],
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Never passes an upstream error text through (spec §8.7 INTERNAL). */
export function toApiError(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  // A node's internal error is a ContractFunctionRevertedError too: only the contract's own answer is not the RPC's.
  if (
    e instanceof BaseError &&
    !(proof.isRevert(e) && e.walk((x) => x instanceof ContractFunctionRevertedError))
  )
    return new ApiError("UPSTREAM_RPC");
  return new ApiError("INTERNAL");
}

export function errorBody(e: ApiError) {
  return {
    error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) },
  };
}

/** The HTTP status REST answers with. WebSocket-only codes (1013) have no HTTP meaning: they map to 503. */
export const httpStatus = (code: ApiCode): number =>
  STATUS[code] >= 400 && STATUS[code] < 600 ? STATUS[code] : 503;

/** Seconds until the next UTC midnight (daily caps reset then). */
export const untilUtcMidnight = (s: number) => 86_400 - (((s % 86_400) + 86_400) % 86_400);
/** Retry-After for an error, in seconds: its own value, else for any other 429 (the daily relay caps) the time until
 *  the next UTC midnight. Every 429 carries one. */
export function retryAfterOf(e: ApiError, nowS: number): number | undefined {
  if (e.retryAfter !== undefined) return e.retryAfter;
  return httpStatus(e.code) === 429 ? untilUtcMidnight(nowS) : undefined;
}

type IssueLike = { path?: readonly unknown[]; message?: string };
const seg = (p: unknown) =>
  String(typeof p === "object" && p !== null && "key" in p ? (p as { key: unknown }).key : p);
/** BAD_REQUEST naming the first failing field, for REST and tRPC alike. */
export function badRequestFrom(issues: readonly IssueLike[] | undefined): ApiError {
  const i = issues?.[0];
  return new ApiError("BAD_REQUEST", {
    field: i?.path?.map(seg).join(".") || null,
    issue: i?.message ?? "invalid",
  });
}
