import { geo } from "@closari/core";
import type { ClientInfo } from "./client.ts";
import type { ApiConfig } from "./config.ts";
import { GEO_NO_COUNTRY } from "./copy/geo.ts";
import { ApiError } from "./errors.ts";
import type { Ctx } from "./procs/registry.ts";

export type GeoDecision = {
  blocked: boolean;
  reason: "country" | "region" | "asn" | "noCountry" | null;
};
export type GeoScope = "buy" | "relay" | "deposit";

/** Values proxies send when they do not know the country (XX) or the client is on Tor (T1): no country. */
const PLACEHOLDER_COUNTRIES = new Set(["XX", "T1"]);

/** The country (ISO 3166-1 alpha-2, or null when missing, malformed or a placeholder) and the region (ISO 3166-2;
 *  a bare subdivision code such as "43" is prefixed with the country). */
export function geoOf(c: Pick<ClientInfo, "country" | "region">): {
  country: string | null;
  region: string | null;
} {
  const raw = c.country?.trim().toUpperCase() ?? "";
  const country = /^[A-Z]{2}$/.test(raw) && !PLACEHOLDER_COUNTRIES.has(raw) ? raw : null;
  const r = c.region?.trim().toUpperCase() ?? "";
  const region = !r ? null : r.includes("-") ? r : country ? `${country}-${r}` : null;
  return { country, region };
}

/** D41: header and strict modes, the core block list, the optional ASN list. Country, region and ASN come only from
 *  a trusted peer (clientInfo), so an untrusted peer has none: it passes in header mode and is blocked in strict. */
export function geoDecision(
  cfg: Pick<ApiConfig, "geofenceMode" | "asnHeader" | "asnBlocklist">,
  c: ClientInfo,
): GeoDecision {
  if (cfg.geofenceMode === "off") return { blocked: false, reason: null };
  const { country, region } = geoOf(c);
  if (country && geo.isBlockedCountry(country)) return { blocked: true, reason: "country" };
  if (region && geo.isBlockedRegion(region)) return { blocked: true, reason: "region" };
  if (cfg.asnHeader && c.asn && cfg.asnBlocklist.includes(c.asn))
    return { blocked: true, reason: "asn" };
  if (cfg.geofenceMode === "strict" && !country) return { blocked: true, reason: "noCountry" };
  return { blocked: false, reason: null };
}

/** New exposure only: buys, relays and pool deposits. Reads, sells, claims and withdrawals never call this. */
export function assertOpen(ctx: Ctx, scope: GeoScope): void {
  const d = geoDecision(ctx.deps.cfg, ctx.client);
  if (!d.blocked) return;
  const text = d.reason === "noCountry" ? GEO_NO_COUNTRY : undefined;
  throw new ApiError("GEO_BLOCKED", { scope, reason: d.reason }, undefined, text);
}
