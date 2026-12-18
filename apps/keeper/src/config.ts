import { type Address, getAddress, type Hex, isAddress } from "viem";

export type KeeperConfig = {
  rpcUrl: string;
  rpcUrl2?: string;
  privateKey: Hex;
  factory: Address;
  tokens?: Address[];
  startBlock: bigint;
  priceSource: "hermes" | "mock";
  hermesUrl?: string;
  hermesApiKey?: string;
  hermesApiKeyHeader: string;
  mockDefaultPrice8: bigint;
  alertWebhookUrl?: string;
  actionDelaySeconds: number;
  tickSeconds: number;
  listWaitSeconds: number;
  listEarlyClose: boolean;
  maxQueueItems: number;
  claimTraders: boolean;
  claimChunk: number;
  claimMaxAgeDays: number;
  bountyClaimMin: bigint;
  logChunkBlocks: bigint;
  rpcBatchSize: number;
  txTimeoutSeconds: number;
  maxFeeGwei?: bigint;
  minBalanceWei: bigint;
  reservedAlertBps: number;
};

export class ConfigError extends Error {
  constructor(problems: string[]) {
    super(`keeper configuration: ${problems.join("; ")}`);
    this.name = "ConfigError";
  }
}

/** Reads the keeper's settings from the environment (M4 spec §7). Secrets never appear in error messages. */
export function loadConfig(env: Record<string, string | undefined>): KeeperConfig {
  const problems: string[] = [];
  const str = (k: string) => {
    const v = env[k]?.trim();
    return v ? v : undefined;
  };
  const req = (k: string) => {
    const v = str(k);
    if (!v) problems.push(`${k} is required`);
    return v ?? "";
  };
  const int = (k: string, def: number, min = 0) => {
    const v = str(k);
    if (v === undefined) return def;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min) {
      problems.push(`${k} must be an integer ≥ ${min}`);
      return def;
    }
    return n;
  };
  const big = (k: string, def?: bigint) => {
    const v = str(k);
    if (v === undefined) return def;
    if (!/^\d+$/.test(v)) {
      problems.push(`${k} must be a whole number`);
      return def;
    }
    return BigInt(v);
  };
  const bool = (k: string, def: boolean) => {
    const v = str(k)?.toLowerCase();
    if (v === undefined) return def;
    if (v !== "true" && v !== "false") problems.push(`${k} must be true or false`);
    return v === "true";
  };
  const addr = (k: string, v: string) => {
    if (!isAddress(v, { strict: false })) {
      problems.push(`${k} must be an address`);
      return "0x0000000000000000000000000000000000000000" as Address;
    }
    return getAddress(v);
  };

  const rpcUrl = req("RPC_URL");
  const key = req("KEEPER_PRIVATE_KEY");
  if (key && !/^0x[0-9a-fA-F]{64}$/.test(key))
    problems.push("KEEPER_PRIVATE_KEY must be 32 bytes of hex");
  const factoryRaw = req("FACTORY_ADDRESS");
  const factory = factoryRaw ? addr("FACTORY_ADDRESS", factoryRaw) : ("0x" as Address);
  const priceSource = (str("PRICE_SOURCE") ?? "hermes") as KeeperConfig["priceSource"];
  if (priceSource !== "hermes" && priceSource !== "mock")
    problems.push("PRICE_SOURCE must be hermes or mock");
  const hermesUrl = str("HERMES_URL");
  if (priceSource === "hermes" && !hermesUrl)
    problems.push("HERMES_URL is required with PRICE_SOURCE=hermes");
  const tokensRaw = str("TOKENS");
  const tokens = tokensRaw?.split(",").map((t) => addr("TOKENS", t.trim()));

  const cfg: KeeperConfig = {
    rpcUrl,
    rpcUrl2: str("RPC_URL_2"),
    privateKey: key as Hex,
    factory,
    tokens,
    startBlock: big("START_BLOCK", 0n) ?? 0n,
    priceSource,
    hermesUrl,
    hermesApiKey: str("HERMES_API_KEY"),
    hermesApiKeyHeader: str("HERMES_API_KEY_HEADER") ?? "Authorization",
    mockDefaultPrice8: big("MOCK_DEFAULT_PRICE8", 10_000_000_000n) ?? 10_000_000_000n,
    alertWebhookUrl: str("ALERT_WEBHOOK_URL"),
    actionDelaySeconds: int("ACTION_DELAY_SECONDS", 0),
    tickSeconds: int("TICK_SECONDS", 5, 1),
    listWaitSeconds: int("LIST_WAIT_SECONDS", 9_000),
    listEarlyClose: bool("LIST_EARLY_CLOSE", false),
    maxQueueItems: int("MAX_QUEUE_ITEMS", 50, 1),
    claimTraders: bool("CLAIM_TRADERS", true),
    claimChunk: int("CLAIM_CHUNK", 100, 1),
    claimMaxAgeDays: int("CLAIM_MAX_AGE_DAYS", 90),
    bountyClaimMin: big("BOUNTY_CLAIM_MIN", 5_000_000n) ?? 5_000_000n,
    logChunkBlocks: big("LOG_CHUNK_BLOCKS", 10_000n) ?? 10_000n,
    rpcBatchSize: int("RPC_BATCH_SIZE", 100, 1),
    txTimeoutSeconds: int("TX_TIMEOUT_SECONDS", 120, 1),
    maxFeeGwei: big("MAX_FEE_GWEI"),
    minBalanceWei: big("MIN_BALANCE_WEI", 10_000_000_000_000_000n) ?? 10_000_000_000_000_000n,
    reservedAlertBps: int("RESERVED_ALERT_BPS", 3_500),
  };
  if (problems.length) throw new ConfigError(problems);
  return cfg;
}
