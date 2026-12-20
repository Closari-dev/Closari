import { z } from "zod";
import { GEO_NOTE, GEO_OPEN, GEO_SCOPE } from "../copy/geo.ts";
import { geoDecision, geoOf } from "../geo.ts";
import { ok, proc } from "./registry.ts";

export const geoGet = proc({
  name: "geo.get",
  kind: "query",
  method: "GET",
  path: "/geo",
  cls: "read",
  description:
    "The caller's country as the proxy reports it, whether new positions are refused, the mode and the scope",
  input: z.object({}),
  async run(ctx) {
    const d = geoDecision(ctx.deps.cfg, ctx.client);
    const { country, region } = geoOf(ctx.client);
    return ok(ctx, {
      country,
      region,
      blocked: d.blocked,
      reason: d.reason,
      mode: ctx.deps.cfg.geofenceMode,
      scope: GEO_SCOPE,
      open: GEO_OPEN,
      note: GEO_NOTE,
    });
  },
});
