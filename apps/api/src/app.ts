import { safeErrorText } from "@closari/service";
import { trpcServer } from "@hono/trpc-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { type ClientInfo, clientInfo, realIpOf } from "./client.ts";
import type { ApiDeps } from "./deps.ts";
import { ApiError, errorBody, httpStatus, retryAfterOf, toApiError } from "./errors.ts";
import { mountRest } from "./rest.ts";
import { ALL_PROCS, appRouter } from "./router.ts";

/** At most this many procedures in one tRPC batch request. */
export const MAX_BATCH = 25;
/** No request comes near this: the largest, a batch of 25 signed buys, is about 20 KB. */
export const MAX_BODY_BYTES = 64 * 1_024;

export type Env = { Variables: { client: ClientInfo }; Bindings: { peer?: string } };

export function createApp(deps: ApiDeps, procs = ALL_PROCS): Hono<Env> {
  const app = new Hono<Env>();
  // D50: any origin, no credentials, no cookies anywhere.
  app.use(
    "*",
    cors({
      origin: "*",
      allowMethods: ["GET", "POST", "OPTIONS"],
      allowHeaders: ["content-type", "authorization"],
      credentials: false,
      exposeHeaders: ["Retry-After"],
      maxAge: 600,
    }),
  );
  // Once per process: a trusted proxy that sends no X-Real-IP puts every client in the proxy's own rate bucket.
  // A loopback health check (curl on the host, a trusted peer) without X-Real-IP raises it too; openApi resolves the
  // alert at startup, so it reflects the current run only.
  let warnedNoRealIp = false;
  app.use("*", async (c, next) => {
    const client = clientInfo(c.req.raw, c.env?.peer ?? "", deps.cfg);
    if (client.trusted && !warnedNoRealIp && !realIpOf(c.req.raw)) {
      warnedNoRealIp = true;
      const msg =
        "a trusted proxy sent no X-Real-IP: its clients share one rate-limit bucket until the proxy sets it (a loopback health check without X-Real-IP also triggers this)";
      deps.log("warn", msg);
      deps.alerts
        .raise("proxyNoRealIp", "proxyNoRealIp", msg)
        .catch((e) => deps.log("warn", "alert failed", { error: safeErrorText(e) }));
    }
    c.set("client", client);
    await next();
  });
  // Whatever stands in front: the body is not read past the limit.
  app.use(
    "*",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => {
        const e = new ApiError("BODY_TOO_LARGE", { maxBytes: MAX_BODY_BYTES });
        return c.json(errorBody(e), httpStatus(e.code) as never);
      },
    }),
  );
  app.use(
    "/trpc/*",
    trpcServer({
      router: appRouter,
      endpoint: "/trpc",
      createContext: (_o, c) => ({ deps, client: c.get("client") }),
      // A batch costs one token per call; the cap bounds the work one request can ask for.
      maxBatchSize: MAX_BATCH,
      // Every 429 carries Retry-After, in a batch too (the longest wait of its items).
      responseMeta({ errors }) {
        let wait: number | undefined;
        for (const e of errors) {
          const r = e.cause instanceof ApiError ? retryAfterOf(e.cause, deps.now()) : undefined;
          if (r !== undefined) wait = Math.max(wait ?? 0, r);
        }
        return wait === undefined ? {} : { headers: { "Retry-After": String(wait) } };
      },
    }),
  );
  mountRest(app, deps, procs);
  app.notFound((c) => c.json(errorBody(new ApiError("NOT_FOUND")), 404));
  app.onError((e, c) => {
    const api = toApiError(e);
    // Procedure failures are logged by runProc; this is for anything thrown outside one.
    if (!(e instanceof ApiError) && (api.code === "INTERNAL" || api.code === "UPSTREAM_RPC"))
      deps.log("error", "request failed", { path: c.req.path, error: safeErrorText(e) });
    const wait = retryAfterOf(api, deps.now());
    if (wait !== undefined) c.header("Retry-After", String(wait));
    return c.json(errorBody(api), httpStatus(api.code) as never);
  });
  return app;
}
