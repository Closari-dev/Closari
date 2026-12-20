import { initTRPC, TRPCError } from "@trpc/server";
import { z } from "zod";
import { ApiError, badRequestFrom, httpStatus, TRPC_CODE, toApiError } from "./errors.ts";
import { accountsGet } from "./procs/accounts.ts";
import { buildersGet } from "./procs/builders.ts";
import { calendarRange } from "./procs/calendar.ts";
import { claimsBuild } from "./procs/claims.ts";
import { geoGet } from "./procs/geo.ts";
import { marketsHistory } from "./procs/history.ts";
import { intentsGet } from "./procs/intents.ts";
import { keysCreate, keysLink } from "./procs/keys.ts";
import { marketsGet, marketsList, marketsTrades } from "./procs/markets.ts";
import { poolGet } from "./procs/pool.ts";
import { poolBuild } from "./procs/poolbuild.ts";
import { positionsGet } from "./procs/positions.ts";
import { marketsQuote } from "./procs/quote.ts";
import { type AnyProc, type Ctx, type ProcDef, runGuards, runProc } from "./procs/registry.ts";
import { settlementsGet } from "./procs/settlements.ts";
import { statsGet } from "./procs/stats.ts";
import { statusGet } from "./procs/status.ts";
import { tradesBuild, tradesRelay } from "./procs/trades.ts";

const t = initTRPC.context<Ctx>().create({
  isDev: false,
  errorFormatter({ shape, error }) {
    const api =
      error.cause instanceof ApiError
        ? error.cause
        : error.code === "BAD_REQUEST"
          ? badRequestFrom(
              (error.cause as { issues?: { path?: unknown[]; message?: string }[] })?.issues,
            )
          : new ApiError("INTERNAL");
    return {
      ...shape,
      message: api.message,
      data: {
        code: shape.data.code,
        httpStatus: httpStatus(api.code),
        apiCode: api.code,
        details: api.details ?? null,
        path: shape.data.path,
      },
    };
  },
});

async function call<I extends z.ZodType, O>(
  d: ProcDef<I, O>,
  ctx: Ctx,
  input: z.output<I>,
): Promise<O> {
  try {
    return await runProc(d, ctx, input);
  } catch (e) {
    const api = toApiError(e);
    throw new TRPCError({ code: TRPC_CODE[api.code], message: api.message, cause: api });
  }
}
/** A procedure with no required input accepts a call with no argument. */
const lenient = <I extends z.ZodType>(s: I) =>
  (s.safeParse({}).success ? z.preprocess((v) => v ?? {}, s) : s) as unknown as z.ZodType<
    z.output<I>,
    {} extends z.input<I> ? z.input<I> | undefined : z.input<I>
  >;
/** The guards run as middleware ahead of .input(): tRPC reads and parses the input only after they pass. */
const guarded = (d: AnyProc) =>
  t.procedure.use(async ({ ctx, next }) => {
    try {
      await runGuards(d, ctx);
    } catch (e) {
      const api = toApiError(e);
      throw new TRPCError({ code: TRPC_CODE[api.code], message: api.message, cause: api });
    }
    return next();
  });
const q = <I extends z.ZodType, O>(d: ProcDef<I, O>) =>
  guarded(d)
    .input(lenient(d.input))
    .query(({ ctx, input }) => call(d, ctx, input as z.output<I>));
const m = <I extends z.ZodType, O>(d: ProcDef<I, O>) =>
  guarded(d)
    .input(lenient(d.input))
    .mutation(({ ctx, input }) => call(d, ctx, input as z.output<I>));

export const appRouter = t.router({
  calendar: t.router({ range: q(calendarRange) }),
  markets: t.router({
    list: q(marketsList),
    get: q(marketsGet),
    history: q(marketsHistory),
    trades: q(marketsTrades),
    quote: q(marketsQuote),
  }),
  trades: t.router({ build: m(tradesBuild), relay: m(tradesRelay), intent: q(intentsGet) }),
  positions: t.router({ get: q(positionsGet) }),
  accounts: t.router({ get: q(accountsGet) }),
  claims: t.router({ build: m(claimsBuild) }),
  pool: t.router({ get: q(poolGet), build: m(poolBuild) }),
  builders: t.router({ get: q(buildersGet) }),
  settlements: t.router({ get: q(settlementsGet) }),
  status: t.router({ get: q(statusGet) }),
  stats: t.router({ get: q(statsGet) }),
  geo: t.router({ get: q(geoGet) }),
  keys: t.router({ create: m(keysCreate), link: m(keysLink) }),
});
export type AppRouter = typeof appRouter;

/** Every procedure, in the order REST mounts them (specific paths before parameterised ones). */
export const ALL_PROCS: AnyProc[] = [
  calendarRange,
  marketsList,
  marketsHistory,
  marketsTrades,
  marketsQuote,
  tradesBuild,
  tradesRelay,
  intentsGet,
  marketsGet,
  positionsGet,
  accountsGet,
  claimsBuild,
  poolGet,
  poolBuild,
  buildersGet,
  settlementsGet,
  statusGet,
  statsGet,
  geoGet,
  keysCreate,
  keysLink,
];
