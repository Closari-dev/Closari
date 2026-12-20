import { safeErrorText } from "@closari/service";
import { trpcServer } from "@hono/trpc-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { type ClientInfo, clientInfo } from "./client.ts";
import type { ApiDeps } from "./deps.ts";
import { ApiError, errorBody, httpStatus, toApiError } from "./errors.ts";
import { mountRest } from "./rest.ts";
import { ALL_PROCS, appRouter } from "./router.ts";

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
  app.use("*", async (c, next) => {
    c.set("client", clientInfo(c.req.raw, c.env?.peer ?? "", deps.cfg));
    await next();
  });
  app.use(
    "/trpc/*",
    trpcServer({
      router: appRouter,
      endpoint: "/trpc",
      createContext: (_o, c) => ({ deps, client: c.get("client") }),
    }),
  );
  mountRest(app, deps, procs);
  app.notFound((c) => c.json(errorBody(new ApiError("NOT_FOUND")), 404));
  app.onError((e, c) => {
    const api = toApiError(e);
    // Procedure failures are logged by runProc; this is for anything thrown outside one.
    if (!(e instanceof ApiError) && (api.code === "INTERNAL" || api.code === "UPSTREAM_RPC"))
      deps.log("error", "request failed", { path: c.req.path, error: safeErrorText(e) });
    if (api.retryAfter !== undefined) c.header("Retry-After", String(api.retryAfter));
    return c.json(errorBody(api), httpStatus(api.code) as never);
  });
  return app;
}
