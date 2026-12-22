import { type AlertWebhooks, alertWebhooks, envReader } from "@closari/service";
import type { Address, Hex } from "viem";

export type KeeperConfig = {
  rpcUrl: string;
  rpcUrl2?: string;
  privateKey: Hex;
  factory: Address;
  tokens?: Address[];
  startBlock: bigint;
  /** Anvil only: write the local MockProxy feeds' rounds (spec §11.1). */
  mockRounds: boolean;
  alertWebhooks: AlertWebhooks;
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

/** Settings removed with the Pyth price source (Chainlink settlement spec §11.1): warned about, never read. */
export const DEPRECATED_KEYS = ["PRICE_SOURCE", "HERMES_URL"] as const;
/** Mock rounds write into MockProxy feeds, which exist only on a local anvil chain (DeployLocal). */
export const MOCK_CHAIN_ID = 31337;

/** Reads the keeper's settings from the environment (M4 spec §7). Secrets never appear in error messages. A
 *  deprecated key gets a one-line warning (its name, never its value). */
export function loadConfig(
  env: Record<string, string | undefined>,
  warn: (msg: string) => void = (m) => console.warn(m),
): KeeperConfig {
  const r = envReader(env);
  const { problems, str, req, int, big, bool, addr } = r;
  for (const k of DEPRECATED_KEYS)
    if (env[k] !== undefined)
      warn(
        `keeper configuration: ${k} is ignored: settlement reads each asset's Chainlink proxy on every chain; MOCK_ROUNDS is for a local anvil chain only`,
      );

  const rpcUrl = req("RPC_URL");
  const key = req("KEEPER_PRIVATE_KEY");
  if (key && !/^0x[0-9a-fA-F]{64}$/.test(key))
    problems.push("KEEPER_PRIVATE_KEY must be 32 bytes of hex");
  const factoryRaw = req("FACTORY_ADDRESS");
  const factory = factoryRaw ? addr("FACTORY_ADDRESS", factoryRaw) : ("0x" as Address);
  const tokensRaw = str("TOKENS");
  const tokens = tokensRaw?.split(",").map((t) => addr("TOKENS", t.trim()));

  const cfg: KeeperConfig = {
    rpcUrl,
    rpcUrl2: str("RPC_URL_2"),
    privateKey: key as Hex,
    factory,
    tokens,
    startBlock: big("START_BLOCK", 0n) ?? 0n,
    mockRounds: bool("MOCK_ROUNDS", false),
    alertWebhooks: alertWebhooks(r),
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

/** MOCK_ROUNDS on any chain but anvil would try MockProxy.setRound on real proxies, alert, and never settle. */
export function assertMockChain(cfg: Pick<KeeperConfig, "mockRounds">, chainId: number): void {
  if (cfg.mockRounds && chainId !== MOCK_CHAIN_ID)
    throw new ConfigError([
      `MOCK_ROUNDS=true needs the local anvil chain (${MOCK_CHAIN_ID}); this RPC serves chain ${chainId}`,
    ]);
}
