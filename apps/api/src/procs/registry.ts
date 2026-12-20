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
export type Guard = (ctx: Ctx, def: AnyProc, input: unknown) => Promise<void>;

export const proc = <I extends z.ZodType, O>(d: ProcDef<I, O>) => d;

/** The one path both tRPC and REST take: guards (rate limits), then the procedure; errors become ApiErrors. */
export async function runProc<I extends z.ZodType, O>(
  d: ProcDef<I, O>,
  ctx: Ctx,
  input: z.output<I>,
): Promise<O> {
  try {
    for (const g of ctx.deps.guards) await g(ctx, d, input);
    return await d.run(ctx, input);
  } catch (e) {
    throw toApiError(e);
  }
}

export async function ok<T>(ctx: Ctx, data: T): Promise<Envelope<T>> {
  return { data, meta: await ctx.deps.meta() };
}

export async function page<T>(ctx: Ctx, data: T[], nextCursor: string | null): Promise<PageOf<T>> {
  return { data, nextCursor, meta: await ctx.deps.meta() };
}
