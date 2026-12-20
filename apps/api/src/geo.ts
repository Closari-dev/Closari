import { geo } from "@closari/core";
import type { ClientInfo } from "./client.ts";
import type { ApiConfig } from "./config.ts";
import { ApiError } from "./errors.ts";
import type { Ctx } from "./procs/registry.ts";

export type GeoDecision = {
  blocked: boolean;
  reason: "country" | "region" | "asn" | "noCountry" | null;
};
export type GeoScope = "buy" | "relay" | "deposit";

/** D41: header and strict modes, the core block list, the optional ASN list. Country, region and ASN come only from
 *  a trusted peer (clientInfo), so an untrusted peer has none: it passes in header mode and is blocked in strict. */
export function geoDecision(
  cfg: Pick<ApiConfig, "geofenceMode" | "asnHeader" | "asnBlocklist">,
  c: ClientInfo,
): GeoDecision {
  if (cfg.geofenceMode === "off") return { blocked: false, reason: null };
  if (c.country && geo.isBlockedCountry(c.country)) return { blocked: true, reason: "country" };
  if (c.region && geo.isBlockedRegion(c.region)) return { blocked: true, reason: "region" };
  if (cfg.asnHeader && c.asn && cfg.asnBlocklist.includes(c.asn))
    return { blocked: true, reason: "asn" };
  if (cfg.geofenceMode === "strict" && !c.country) return { blocked: true, reason: "noCountry" };
  return { blocked: false, reason: null };
}

/** New exposure only: buys, relays and deposits. Reads, sells, claims and withdrawals never call this. */
export function assertOpen(ctx: Ctx, scope: GeoScope): void {
  const d = geoDecision(ctx.deps.cfg, ctx.client);
  if (d.blocked) throw new ApiError("GEO_BLOCKED", { scope, reason: d.reason });
}
