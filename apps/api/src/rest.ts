import type { Hono } from "hono";
import type { Env } from "./app.ts";
import type { ApiDeps } from "./deps.ts";
import { badRequestFrom } from "./errors.ts";
import { type AnyProc, runGuards, runProc } from "./procs/registry.ts";

/** The REST mirror (D28): the same procedures at /v1, path and query (GET) or body (POST) as the input. */
export function mountRest(app: Hono<Env>, deps: ApiDeps, procs: AnyProc[]): void {
  for (const d of procs) {
    app.on(d.method, `/v1${d.path}`, async (c) => {
      const ctx = { deps, client: c.get("client") };
      // The rate limit is paid before the body is read or the input parsed.
      await runGuards(d, ctx);
      const body = d.method === "POST" ? await c.req.json().catch(() => ({})) : {};
      const raw = {
        ...(d.method === "GET" ? c.req.query() : (body as Record<string, unknown>)),
        ...c.req.param(),
      };
      const parsed = d.input.safeParse(raw);
      if (!parsed.success) {
        throw badRequestFrom(parsed.error.issues);
      }
      return c.json(await runProc(d, ctx, parsed.data));
    });
  }
}
