import { calendar } from "@closari/core";
import { getAddress } from "viem";
import { z } from "zod";

export const zAddress = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/)
  .transform((a) => getAddress(a))
  .describe("An address in any casing");
/** About year 2243: far beyond any calendar table, and still a safe Postgres integer. */
export const MAX_DAY_ID = 100_000;
/** Unix seconds up to year 2100. */
export const MAX_TS = 4_102_444_800;
export const isBounded = (v: unknown, max: number): boolean =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max;
const isoDate = (s: string) => {
  try {
    return calendar.isoOf(calendar.dayIdOf(s)) === s;
  } catch {
    return false;
  }
};
export const zDay = z
  .union([
    z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .refine(isoDate),
    z.coerce.number().int().min(0).max(MAX_DAY_ID),
  ])
  .transform((v) => (typeof v === "number" ? v : calendar.dayIdOf(v)))
  .describe("An ET trading date as YYYY-MM-DD, or a dayId");
export const zLimit = z.coerce
  .number()
  .int()
  .min(1)
  .max(500)
  .default(50)
  .describe("Page size, 1 to 500 (default 50)");
export const zCursor = z
  .string()
  .max(400)
  .optional()
  .describe("The nextCursor of the previous page");
export const zUint = z
  .union([z.string().regex(/^\d+$/), z.number().int().min(0)])
  .transform((v) => BigInt(v))
  .describe("A whole number in base units, as a decimal string");
export const zKind = z.enum(["ABOVE", "RANGE"]).describe("Market format");
export const zState = z
  .enum(["TRADING", "RESOLVED", "VOIDED"])
  .describe(
    "Market state. TRADING lasts until the result, also after haltTs, when no trade is possible",
  );
/** A uint256: zUint below 2^256, so ABI encoding cannot fail on it. */
export const zUint256 = zUint
  .refine((v) => v < 2n ** 256n, "at most 2^256 - 1")
  .describe("A whole number in base units, as a decimal string, below 2^256");
