import { envReader, ServiceConfigError } from "@closari/service";
import type { Address, Hex } from "viem";
import { parseCidr } from "./client.ts";

export type GeofenceMode = "off" | "header" | "strict";
export type ApiConfig = {
  databaseUrl: string;
  rpcUrl: string;
  factory: Address;
  host: string;
  port: number;
  trustedProxyCidrs: string[];
  geofenceMode: GeofenceMode;
  countryHeader: string;
  regionHeader?: string;
  asnHeader?: string;
  asnBlocklist: string[];
  gasMarginBps: number;
  usdgEip712Name?: string;
  usdgEip712Version?: string;
  relayerPrivateKey?: Hex;
  relayEnabled: boolean;
  relayPerAccountDay: number;
  relayDailyMax: number;
  relayDailyGasWei?: bigint;
  relayMinBalanceWei?: bigint;
  maxFeeGwei?: bigint;
  alertWebhookUrl?: string;
  rpcBatchSize: number;
};

const list = (v: string | undefined) =>
  v
    ? v
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean)
    : [];

/** Spec §10.2. Secrets (DATABASE_URL, RELAYER_PRIVATE_KEY, ALERT_WEBHOOK_URL) never appear in messages. */
export function loadApiConfig(env: Record<string, string | undefined>): ApiConfig {
  const r = envReader(env);
  const f = r.req("FACTORY_ADDRESS");
  const mode = (r.str("GEOFENCE_MODE") ?? "header") as GeofenceMode;
  if (!["off", "header", "strict"].includes(mode))
    r.problems.push("GEOFENCE_MODE must be off, header or strict");
  const key = r.str("RELAYER_PRIVATE_KEY");
  if (key && !/^0x[0-9a-fA-F]{64}$/.test(key))
    r.problems.push("RELAYER_PRIVATE_KEY must be 32 bytes of hex");
  const gasMarginBps = r.int("GAS_MARGIN_BPS", 2_500);
  if (gasMarginBps < 2_000) r.problems.push("GAS_MARGIN_BPS must be at least 2000");
  const cidrs = list(r.str("TRUSTED_PROXY_CIDRS") ?? "127.0.0.1/32,::1/128");
  if (cidrs.some((c) => !parseCidr(c)))
    r.problems.push("TRUSTED_PROXY_CIDRS has a malformed entry (expected address or address/bits)");
  const cfg: ApiConfig = {
    databaseUrl: r.req("DATABASE_URL"),
    rpcUrl: r.req("RPC_URL"),
    factory: f ? r.addr("FACTORY_ADDRESS", f) : ("0x" as Address),
    host: r.str("API_HOST") ?? "127.0.0.1",
    port: r.int("API_PORT", 18_620, 1),
    trustedProxyCidrs: cidrs,
    geofenceMode: mode,
    countryHeader: (r.str("GEOFENCE_COUNTRY_HEADER") ?? "X-Closari-Country").toLowerCase(),
    regionHeader: r.str("GEOFENCE_REGION_HEADER")?.toLowerCase(),
    asnHeader: r.str("GEOFENCE_ASN_HEADER")?.toLowerCase(),
    asnBlocklist: list(r.str("GEOFENCE_ASN_BLOCKLIST")).map((a) => a.replace(/^AS/i, "")),
    gasMarginBps,
    usdgEip712Name: r.str("USDG_EIP712_NAME"),
    usdgEip712Version: r.str("USDG_EIP712_VERSION"),
    relayerPrivateKey: key && /^0x[0-9a-fA-F]{64}$/.test(key) ? (key as Hex) : undefined,
    relayEnabled: r.bool("RELAY_ENABLED", true),
    relayPerAccountDay: r.int("RELAY_PER_ACCOUNT_DAY", 20, 1),
    relayDailyMax: r.int("RELAY_DAILY_MAX", 500, 1),
    relayDailyGasWei: r.big("RELAY_DAILY_GAS_WEI"),
    relayMinBalanceWei: r.big("RELAY_MIN_BALANCE_WEI"),
    maxFeeGwei: r.big("MAX_FEE_GWEI"),
    alertWebhookUrl: r.str("ALERT_WEBHOOK_URL"),
    rpcBatchSize: r.int("RPC_BATCH_SIZE", 100, 1),
  };
  if (r.problems.length) throw new ServiceConfigError("api", r.problems);
  return cfg;
}
