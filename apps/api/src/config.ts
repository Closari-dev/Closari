import { poolCopy } from "@closari/core";
import {
  type AlertWebhooks,
  alertWebhooks,
  envReader,
  LIVE_CHAIN_ID,
  ServiceConfigError,
} from "@closari/service";
import type { Address, Hex } from "viem";
import { parseCidr } from "./client.ts";
import { RPC_MAX_PER_SECOND } from "./reads.ts";

/** Gas ceiling of one relayed transaction (RELAY_MAX_GAS): the build's FALLBACK_GAS.buy. A relay whose estimate is
 *  above it is refused, and no relayed transaction is sent with a higher gas limit. */
export const RELAY_MAX_GAS_DEFAULT = 600_000n;
/** The typical fee per gas behind the RELAY_DAILY_GAS_WEI default: 1 gwei. */
export const RELAY_TYPICAL_FEE_WEI = 1_000_000_000n;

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
  relayPublicTestAccounts: boolean;
  relayPerAccountDay: number;
  /** Relays of one connection a UTC day, over all accounts. */
  relayPerConnectionDay: number;
  /** The least cost of a relayed buy before its fee, in USDC base units. */
  relayMinGross: bigint;
  /** The least deposit into the pool of anybody but the team, in USDC base units. */
  poolMinDeposit: bigint;
  relayDailyMax: number;
  relayMaxGas: bigint;
  relayDailyGasWei: bigint;
  relayMinBalanceWei?: bigint;
  maxFeeGwei?: bigint;
  alertWebhooks: AlertWebhooks;
  rpcBatchSize: number;
  /** The API's requests to the RPC for quotes, pages and builds together. */
  rpcMaxPerSecond: number;
};

const list = (v: string | undefined) =>
  v
    ? v
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean)
    : [];

/** What can only be checked once the RPC has named its chain. In `header` mode a request without a country passes, so on the
 *  live chain a proxy that sends none would block nobody. */
export function assertLiveSettings(cfg: Pick<ApiConfig, "geofenceMode">, chainId: number): void {
  if (chainId === LIVE_CHAIN_ID && cfg.geofenceMode !== "strict")
    throw new ServiceConfigError("api", [
      `GEOFENCE_MODE must be strict on chain ${LIVE_CHAIN_ID}: any other mode lets a request without a country open positions`,
    ]);
}

/** Spec §10.2. Secrets (DATABASE_URL, RELAYER_PRIVATE_KEY, the ALERT_WEBHOOK_URL variables) never appear in messages. */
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
  const relayDailyMax = r.int("RELAY_DAILY_MAX", 500, 1);
  const relayMaxGas = r.big("RELAY_MAX_GAS", RELAY_MAX_GAS_DEFAULT) ?? RELAY_MAX_GAS_DEFAULT;
  if (relayMaxGas < 21_000n) r.problems.push("RELAY_MAX_GAS must be at least 21000");
  // 7150 would mean 0.00715 USDC: an amount under 1 USDC is taken for one that lacks its six decimals.
  const cfg: ApiConfig = {
    databaseUrl: r.postgres("DATABASE_URL"),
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
    // Local test runs trade with anvil's public accounts. Never set it where strangers can reach the API.
    relayPublicTestAccounts: r.bool("RELAY_PUBLIC_TEST_ACCOUNTS", false),
    relayPerAccountDay: r.int("RELAY_PER_ACCOUNT_DAY", 20, 1),
    relayPerConnectionDay: r.int("RELAY_PER_CONNECTION_DAY", 100, 1),
    relayMinGross: r.big("RELAY_MIN_GROSS", 1_000_000n) ?? 1_000_000n,
    poolMinDeposit: r.big("POOL_MIN_DEPOSIT", poolCopy.MIN_DEPOSIT) ?? poolCopy.MIN_DEPOSIT,
    relayDailyMax,
    relayMaxGas,
    // Default: every relay of a full day at the gas ceiling and a typical 1 gwei fee
    // (RELAY_DAILY_MAX × RELAY_MAX_GAS × 1 gwei; 500 × 600,000 × 1e9 wei = 0.3 ETH).
    relayDailyGasWei:
      r.big("RELAY_DAILY_GAS_WEI") ?? BigInt(relayDailyMax) * relayMaxGas * RELAY_TYPICAL_FEE_WEI,
    relayMinBalanceWei: r.big("RELAY_MIN_BALANCE_WEI"),
    maxFeeGwei: r.big("MAX_FEE_GWEI"),
    alertWebhooks: alertWebhooks(r),
    rpcBatchSize: r.int("RPC_BATCH_SIZE", 100, 1),
    rpcMaxPerSecond: r.int("RPC_MAX_PER_SECOND", RPC_MAX_PER_SECOND, 4),
  };
  if (r.problems.length) throw new ServiceConfigError("api", r.problems);
  return cfg;
}
