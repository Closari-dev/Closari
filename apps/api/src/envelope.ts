import { fromTs } from "@closari/db";
import { ApiError } from "./errors.ts";

export const API_VERSION = "1";
export type Meta = {
  apiVersion: "1";
  chainId: number;
  indexedBlock: number | null;
  headBlock: number | null;
};
export type Envelope<T> = { data: T; meta: Meta };
export type PageOf<T> = Envelope<T[]> & { nextCursor: string | null };

/** D30: integers wider than 32 bits as decimal strings, timestamps as unix seconds. Raw `sql` returns timestamps
 *  as strings (see @closari/db), so `ts` takes either form. */
export const enc = {
  big: (v: bigint | null | undefined): string | null =>
    v === null || v === undefined ? null : v.toString(),
  ts: (d: Date | string | null | undefined): number | null =>
    d === null || d === undefined || d === "" ? null : Math.floor(fromTs(d).getTime() / 1_000),
  bigs: (xs: readonly (bigint | string)[]): string[] => xs.map((x) => x.toString()),
};

/** D31: an opaque base64url cursor of the last sort key. */
export function encodeCursor(k: unknown): string {
  return Buffer.from(JSON.stringify(k)).toString("base64url");
}

/** Rejects anything that does not decode to the shape `valid` accepts: a cursor is client input. */
export function decodeCursor<T>(s: string, valid?: (v: unknown) => boolean): T {
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
  } catch {
    throw new ApiError("BAD_REQUEST", { field: "cursor" });
  }
  if (valid && !valid(v)) throw new ApiError("BAD_REQUEST", { field: "cursor" });
  return v as T;
}
