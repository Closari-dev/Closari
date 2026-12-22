import { parseCidr } from "@closari/api/client";
import { envReader, isKnown, ServiceConfigError } from "@closari/service";
import type { Address, Hex } from "viem";
import { privateKeyToAddress } from "viem/accounts";

/** The only chain this service works on: anvil's. */
export const CHAIN_ID = 31_337;

export type TestnetConfig = {
  rpcUrl: string;
  factory: Address;
  host: string;
  port: number;
  trustedProxyCidrs: string[];
  /** Web origins that may ask for test money from a browser. */
  siteOrigins: string[];
  /** Without a key the faucet is off. */
  faucetPrivateKey?: Hex;
  faucetDailyMax: number;
  faucetStateFile?: string;
  rpcPerMinute: number;
  sendPerMinute: number;
  sendPerMinuteTotal: number;
  sendPerDay: number;
  sendPerDayTotal: number;
  maxInflight: number;
  logRangeMax: number;
  maxTxGas: bigint;
};

const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

function isOrigin(v: string): boolean {
  try {
    const u = new URL(v);
    return /^https?:$/.test(u.protocol) && u.origin === v;
  } catch {
    return false;
  }
}

/** Secrets (FAUCET_PRIVATE_KEY, a key inside RPC_URL) never appear in messages. */
export function loadTestnetConfig(env: Record<string, string | undefined>): TestnetConfig {
  const r = envReader(env);
  const f = r.req("FACTORY_ADDRESS");
  const host = r.str("TESTNET_HOST") ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "::1")
    r.problems.push("TESTNET_HOST must be 127.0.0.1 or ::1 (the proxy stands in front)");
  const cidrs = list(r.str("TRUSTED_PROXY_CIDRS") ?? "127.0.0.1/32,::1/128");
  if (cidrs.some((c) => !parseCidr(c)))
    r.problems.push("TRUSTED_PROXY_CIDRS has a malformed entry (expected address or address/bits)");
  const siteOrigins = list(r.str("SITE_ORIGINS"));
  if (!siteOrigins.every(isOrigin))
    r.problems.push("SITE_ORIGINS must hold web origins (scheme and host, no path)");
  const key = r.str("FAUCET_PRIVATE_KEY");
  let faucetPrivateKey: Hex | undefined;
  if (key !== undefined) {
    if (siteOrigins.length === 0) r.problems.push("SITE_ORIGINS is required when the faucet is on");
    try {
      if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("shape");
      if (isKnown(privateKeyToAddress(key as Hex)))
        r.problems.push("FAUCET_PRIVATE_KEY must not be one of anvil's public test keys");
      faucetPrivateKey = key as Hex;
    } catch {
      r.problems.push("FAUCET_PRIVATE_KEY must be a private key, 32 bytes of hex");
    }
  }
  const maxTxGas = r.big("MAX_TX_GAS", 3_000_000n) ?? 3_000_000n;
  if (maxTxGas < 21_000n) r.problems.push("MAX_TX_GAS must be at least 21000");
  const cfg: TestnetConfig = {
    rpcUrl: r.req("RPC_URL"),
    factory: f ? r.addr("FACTORY_ADDRESS", f) : ("0x" as Address),
    host,
    port: r.int("TESTNET_PORT", 18_650, 1),
    trustedProxyCidrs: cidrs,
    siteOrigins,
    faucetPrivateKey,
    faucetDailyMax: r.int("FAUCET_DAILY_MAX", 300, 1),
    faucetStateFile: r.str("FAUCET_STATE_FILE"),
    // A full batch of log reads costs 200: a smaller bucket could never serve one.
    rpcPerMinute: r.int("RPC_PER_MINUTE", 600, 200),
    sendPerMinute: r.int("SEND_PER_MINUTE", 20, 20),
    sendPerMinuteTotal: r.int("SEND_PER_MINUTE_TOTAL", 120, 20),
    sendPerDay: r.int("SEND_PER_DAY", 300, 1),
    sendPerDayTotal: r.int("SEND_PER_DAY_TOTAL", 20_000, 1),
    maxInflight: r.int("MAX_INFLIGHT", 6, 1),
    logRangeMax: r.int("LOG_RANGE_MAX", 5_000, 1),
    maxTxGas,
  };
  if (r.problems.length) throw new ServiceConfigError("testnet", r.problems);
  return cfg;
}
