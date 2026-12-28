import { BASE } from "@closari/core/chain";
import { envReader, ServiceConfigError } from "@closari/service";
import type { Address } from "viem";
import { type Cidr, isIp, parseCidr } from "./http/cidr.ts";

export type Transport = "stdio" | "http";
export type HeaderNames = { country: string; region: string; asn: string };
/** D32: `auto` tries the API and falls back to the chain; `api` reads the chain only for the chain-only tools and, when
 *  the chain is configured, the LP share decimals of an LP withdrawal and the Chainlink feed that a settlement record is
 *  checked against; `recovery` never calls the API. */
export type ModeSetting = "auto" | "api" | "recovery";
export const MODE_SETTINGS: readonly ModeSetting[] = ["auto", "api", "recovery"];
export type McpConfig = {
  transport: Transport;
  mode: ModeSetting;
  /** The chain that everything handed to an agent has to be for. */
  chainId: number;
  /** Can hold a provider key: never logged and never in a message. */
  rpcUrl: string | null;
  factory: Address | null;
  startBlock: bigint;
  apiUrl: string;
  /** The local address that calls to the API come from; null: the system chooses. */
  apiSource: string | null;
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

const isHttpUrl = (v: string) => {
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
};

/** Every spec §9 variable, and D32's recovery variables. Problems are collected; values never appear in messages
 *  (some are secrets: the API key, and the RPC URL, which can hold a provider key). `opts.recovery` is stdio's
 *  `--recovery` flag; it forces recovery mode. */
export function loadMcpConfig(
  env: Record<string, string | undefined>,
  transport: Transport,
  opts: { recovery?: boolean } = {},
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
  const apiSource = r.str("MCP_API_SOURCE_ADDRESS") ?? null;
  if (apiSource !== null && !isIp(apiSource))
    p.push("MCP_API_SOURCE_ADDRESS must be an IP address");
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
  const modeText = r.str("CLOSARI_MODE")?.toLowerCase() ?? "auto";
  const envMode = MODE_SETTINGS.find((m) => m === modeText);
  if (!envMode) p.push("CLOSARI_MODE must be auto, api or recovery");
  const mode: ModeSetting = opts.recovery ? "recovery" : (envMode ?? "auto");
  const rpcText = r.str("CLOSARI_RPC_URL");
  const rpcUrl = rpcText !== undefined && isHttpUrl(rpcText) ? rpcText : null;
  if (rpcText !== undefined && rpcUrl === null)
    p.push("CLOSARI_RPC_URL must be an http or https URL");
  const factoryText = r.str("CLOSARI_FACTORY");
  const factory = factoryText === undefined ? null : r.addr("CLOSARI_FACTORY", factoryText);
  const startBlock = r.big("CLOSARI_START_BLOCK", 0n) ?? 0n;
  if (mode === "recovery" && (rpcText === undefined || factoryText === undefined))
    p.push("recovery mode needs both CLOSARI_RPC_URL and CLOSARI_FACTORY");
  else if ((rpcText === undefined) !== (factoryText === undefined))
    p.push("CLOSARI_RPC_URL and CLOSARI_FACTORY must be set together");
  const chainId = r.int("CLOSARI_CHAIN_ID", BASE.id, 1);
  if (chainId !== BASE.id && (rpcText === undefined || factoryText === undefined))
    p.push(
      "CLOSARI_CHAIN_ID other than 8453 needs CLOSARI_RPC_URL and CLOSARI_FACTORY: only Base's contracts are known without them",
    );
  const header = (k: string, def: string) => (r.str(k) ?? def).toLowerCase();
  const cfg: McpConfig = {
    transport,
    mode,
    chainId,
    rpcUrl,
    factory,
    startBlock,
    apiUrl,
    apiSource,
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
