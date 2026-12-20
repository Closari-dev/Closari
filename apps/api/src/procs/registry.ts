import { safeErrorText } from "@closari/service";
import type { z } from "zod";
import type { ClientInfo } from "../client.ts";
import type { ApiDeps } from "../deps.ts";
import type { Envelope, PageOf } from "../envelope.ts";
import { toApiError } from "../errors.ts";

export type Cls = "read" | "quote" | "build" | "relay" | "key";
export type Ctx = { deps: ApiDeps; client: ClientInfo };
export type ProcDef<I extends z.ZodType, O> = {
  name: string;
  kind: "query" | "mutation";
  method: "GET" | "POST";
  path: string;
  cls: Cls;
  description: string;
  input: I;
  run(ctx: Ctx, input: z.output<I>): Promise<O>;
};
// biome-ignore lint/suspicious/noExplicitAny: a heterogeneous list of procedures
export type AnyProc = ProcDef<any, any>;
/** Runs before the input is parsed: `input` is not available to it. */
export type Guard = (ctx: Ctx, def: AnyProc, input?: unknown) => Promise<void>;

export const proc = <I extends z.ZodType, O>(d: ProcDef<I, O>) => d;

const fail = (name: string, ctx: Ctx, e: unknown) => {
  const api = toApiError(e);
  // The original cause is the only trace of an unexpected failure; the client sees the fixed message only.
  if (api.code === "INTERNAL" || api.code === "UPSTREAM_RPC")
    ctx.deps.log("error", "procedure failed", {
      proc: name,
      code: api.code,
      error: safeErrorText(e),
    });
  return api;
};

/** The guards (the rate limit). REST and tRPC run them before the input is read or parsed, so a request with invalid
 *  input still pays; errors become ApiErrors. */
export async function runGuards(d: AnyProc, ctx: Ctx): Promise<void> {
  try {
    for (const g of ctx.deps.guards) await g(ctx, d, undefined);
  } catch (e) {
    throw fail(d.name, ctx, e);
  }
}

/** The procedure on parsed input; errors become ApiErrors. Callers run runGuards first (REST and tRPC both do). */
export async function runProc<I extends z.ZodType, O>(
  d: ProcDef<I, O>,
  ctx: Ctx,
  input: z.output<I>,
): Promise<O> {
  try {
    return await d.run(ctx, input);
  } catch (e) {
    throw fail(d.name, ctx, e);
  }
}

export async function ok<T>(ctx: Ctx, data: T): Promise<Envelope<T>> {
  return { data, meta: await ctx.deps.meta() };
}

export async function page<T>(ctx: Ctx, data: T[], nextCursor: string | null): Promise<PageOf<T>> {
  return { data, nextCursor, meta: await ctx.deps.meta() };
}
