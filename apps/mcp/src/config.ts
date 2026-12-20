import { envReader, ServiceConfigError } from "@closari/service";
import type { Address } from "viem";
import { type Cidr, parseCidr } from "./http/cidr.ts";

export type Transport = "stdio" | "http";
export type HeaderNames = { country: string; region: string; asn: string };
export type McpConfig = {
  transport: Transport;
  apiUrl: string;
  apiKey: string | null;
  timeoutMs: number;
  builder: Address | null;
  host: string;
  port: number;
  trustedProxyCidrs: Cidr[];
  inHeaders: HeaderNames;
  outHeaders: HeaderNames;
  allowedHosts: string[];
  allowedOrigins: string[];
};

export const API_KEY_RE = /^cls_[A-Za-z0-9_-]{43}$/;
/** The API's geofence header names (M5a §8.8), lower-cased. */
export const DEFAULT_HEADERS: HeaderNames = {
  country: "x-closari-country",
  region: "x-closari-region",
  asn: "x-closari-asn",
};
const LOOPBACK_NAMES = ["localhost", "127.0.0.1", "[::1]"];
const list = (v: string | undefined) =>
  v === undefined
    ? undefined
    : v
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);

/** Every spec §9 variable. Problems are collected; values never appear in messages (some are secrets). */
export function loadMcpConfig(
  env: Record<string, string | undefined>,
  transport: Transport,
): McpConfig {
  const r = envReader(env);
  const p = r.problems;
  let apiUrl = r.str("CLOSARI_API_URL") ?? "http://127.0.0.1:18620";
  try {
    const u = new URL(apiUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("scheme");
    apiUrl = apiUrl.replace(/\/+$/, "");
  } catch {
    p.push("CLOSARI_API_URL must be an http or https URL");
  }
  const key = r.str("CLOSARI_API_KEY");
  if (key !== undefined && transport === "http")
    p.push("CLOSARI_API_KEY is for stdio only; a hosted endpoint forwards each caller's own key");
  else if (key !== undefined && !API_KEY_RE.test(key)) p.push("CLOSARI_API_KEY must be a cls_ key");
  const timeoutMs = r.int("CLOSARI_API_TIMEOUT_MS", 15_000, 1);
  const builderText = r.str("CLOSARI_BUILDER");
  const builder = builderText === undefined ? null : r.addr("CLOSARI_BUILDER", builderText);
  const port = r.int("MCP_PORT", 18_640, 1);
  if (port > 65_535) p.push("MCP_PORT must be at most 65535");
  const trustedProxyCidrs: Cidr[] = [];
  for (const c of list(r.str("MCP_TRUSTED_PROXY_CIDRS")) ?? ["127.0.0.1/32", "::1/128"]) {
    const parsed = parseCidr(c);
    if (parsed) trustedProxyCidrs.push(parsed);
    else p.push("MCP_TRUSTED_PROXY_CIDRS must be a comma list of CIDRs");
  }
  const header = (k: string, def: string) => (r.str(k) ?? def).toLowerCase();
  const cfg: McpConfig = {
    transport,
    apiUrl,
    apiKey: transport === "stdio" && key !== undefined && API_KEY_RE.test(key) ? key : null,
    timeoutMs,
    builder,
    host: r.str("MCP_HOST") ?? "127.0.0.1",
    port,
    trustedProxyCidrs,
    inHeaders: {
      country: header("MCP_COUNTRY_HEADER", DEFAULT_HEADERS.country),
      region: header("MCP_REGION_HEADER", DEFAULT_HEADERS.region),
      asn: header("MCP_ASN_HEADER", DEFAULT_HEADERS.asn),
    },
    outHeaders: {
      country: header("API_COUNTRY_HEADER", DEFAULT_HEADERS.country),
      region: header("API_REGION_HEADER", DEFAULT_HEADERS.region),
      asn: header("API_ASN_HEADER", DEFAULT_HEADERS.asn),
    },
    allowedHosts: list(r.str("MCP_ALLOWED_HOSTS")) ?? [...LOOPBACK_NAMES],
    allowedOrigins: list(r.str("MCP_ALLOWED_ORIGINS")) ?? [...LOOPBACK_NAMES],
  };
  if (p.length) throw new ServiceConfigError("mcp", [...new Set(p)]);
  return cfg;
}
