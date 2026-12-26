import {
  type AlertWebhooks,
  alertWebhooks,
  envReader,
  heartbeatUrl,
  LIVE_CHAIN_ID,
  LOG_ADDRESSES_MAX,
  MOCK_CHAIN_ID,
  ServiceConfigError,
} from "@closari/service";
import type { Address, Hex } from "viem";

export type KeeperConfig = {
  rpcUrl: string;
  rpcUrl2?: string;
  /** Which RPC is asked before the other for nonces, sends and receipts (TX_RPC). */
  txRpc?: "primary" | "secondary";
  privateKey: Hex;
  factory: Address;
  tokens?: Address[];
  /** Unset: 0. On the live chain it must be set. */
  startBlock?: bigint;
  /** Anvil only: write the local MockProxy feeds' rounds (spec §11.1). */
  mockRounds: boolean;
  alertWebhooks: AlertWebhooks;
  heartbeatUrl?: string;
  actionDelaySeconds: number;
  tickSeconds: number;
  listWaitSeconds: number;
  listEarlyClose: boolean;
  maxQueueItems: number;
  claimTraders: boolean;
  /** Base units of USDC. The keeper pays no smaller claim: its trader can still claim it. */
  claimMin: bigint;
  claimChunk: number;
  claimMaxAgeDays: number;
  bountyClaimMin: bigint;
  logChunkBlocks: bigint;
  /** Addresses in one request for logs. Public RPCs take 10. */
  logAddressesMax: number;
  rpcBatchSize: number;
  txTimeoutSeconds: number;
  maxFeeGwei?: bigint;
  /** What the wallet keeps for settling. Unset: see reserveOf. */
  minBalanceWei?: bigint;
  /** Unset: from the pool's own limit (reserveAlertBps). */
  reservedAlertBps?: number;
};

export class ConfigError extends ServiceConfigError {
  constructor(problems: string[]) {
    super("keeper", problems);
  }
}

/** Settings removed with the Pyth price source (Chainlink settlement spec §11.1): warned about, never read. */
export const DEPRECATED_KEYS = ["PRICE_SOURCE", "HERMES_URL"] as const;
/** Mock rounds write into MockProxy feeds, which exist only on a local anvil chain (DeployLocal). */
export { MOCK_CHAIN_ID };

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

  if (env.RPC_URL_2 !== undefined)
    warn("keeper configuration: RPC_URL_2 is deprecated: rename it to RPC_URL_SECONDARY");

  const rpcUrl = req("RPC_URL");
  const key = req("KEEPER_PRIVATE_KEY");
  if (key && !/^0x[0-9a-fA-F]{64}$/.test(key))
    problems.push("KEEPER_PRIVATE_KEY must be 32 bytes of hex");
  const factoryRaw = req("FACTORY_ADDRESS");
  const factory = factoryRaw ? addr("FACTORY_ADDRESS", factoryRaw) : ("0x" as Address);
  const tokensRaw = str("TOKENS");
  const tokens = tokensRaw?.split(",").map((t) => addr("TOKENS", t.trim()));

  const txRpc = str("TX_RPC") ?? "primary";
  if (txRpc !== "primary" && txRpc !== "secondary")
    problems.push("TX_RPC must be primary or secondary");
  const cfg: KeeperConfig = {
    rpcUrl,
    txRpc: txRpc === "secondary" ? "secondary" : "primary",
    rpcUrl2: str("RPC_URL_SECONDARY") ?? str("RPC_URL_2"),
    privateKey: key as Hex,
    factory,
    tokens,
    startBlock: big("START_BLOCK"),
    mockRounds: bool("MOCK_ROUNDS", false),
    alertWebhooks: alertWebhooks(r),
    heartbeatUrl: heartbeatUrl(r),
    actionDelaySeconds: int("ACTION_DELAY_SECONDS", 0),
    tickSeconds: int("TICK_SECONDS", 5, 1),
    listWaitSeconds: int("LIST_WAIT_SECONDS", 9_000),
    listEarlyClose: bool("LIST_EARLY_CLOSE", false),
    maxQueueItems: int("MAX_QUEUE_ITEMS", 150, 1),
    claimTraders: bool("CLAIM_TRADERS", true),
    claimMin: big("CLAIM_MIN", 100_000n) ?? 100_000n,
    claimChunk: int("CLAIM_CHUNK", 100, 1),
    claimMaxAgeDays: int("CLAIM_MAX_AGE_DAYS", 90),
    bountyClaimMin: big("BOUNTY_CLAIM_MIN", 5_000_000n) ?? 5_000_000n,
    logChunkBlocks: big("LOG_CHUNK_BLOCKS", 10_000n) ?? 10_000n,
    logAddressesMax: int("LOG_ADDRESSES_MAX", LOG_ADDRESSES_MAX, 1),
    rpcBatchSize: int("RPC_BATCH_SIZE", 100, 1),
    txTimeoutSeconds: int("TX_TIMEOUT_SECONDS", 120, 1),
    maxFeeGwei: big("MAX_FEE_GWEI"),
    minBalanceWei: big("MIN_BALANCE_WEI"),
    reservedAlertBps: env.RESERVED_ALERT_BPS ? int("RESERVED_ALERT_BPS", 3_500) : undefined,
  };
  if (cfg.txRpc === "secondary" && cfg.rpcUrl2 === undefined)
    problems.push("TX_RPC is secondary, but RPC_URL_SECONDARY is not set");
  if (cfg.maxFeeGwei === 0n) problems.push("MAX_FEE_GWEI must be at least 1");
  if (problems.length) throw new ConfigError(problems);
  return cfg;
}

/** Settling, sweeping and listing five stocks takes about this much gas a day. */
const GAS_OF_A_DAY = 50_000_000n;

/** The gas money kept for settling: MIN_BALANCE_WEI, or on the live chain one day of five stocks at MAX_FEE_GWEI, and 0.01
 *  ETH elsewhere. */
export function reserveOf(
  cfg: Pick<KeeperConfig, "minBalanceWei" | "maxFeeGwei">,
  chainId: number,
): bigint {
  if (cfg.minBalanceWei !== undefined) return cfg.minBalanceWei;
  return chainId === LIVE_CHAIN_ID && cfg.maxFeeGwei !== undefined
    ? GAS_OF_A_DAY * cfg.maxFeeGwei * 1_000_000_000n
    : 10_000_000_000_000_000n;
}

/** What can only be checked once the RPC has named its chain. Mock rounds on any chain but anvil would try
 *  MockProxy.setRound on real proxies, alert, and never settle. On the live chain one RPC is not enough, and a scan from block 0
 *  would take hours; without MAX_FEE_GWEI nothing limits what a transaction may cost. Names every problem, and no
 *  value. */
export function assertChain(
  cfg: Pick<KeeperConfig, "mockRounds" | "rpcUrl" | "rpcUrl2" | "startBlock" | "maxFeeGwei">,
  chainId: number,
): void {
  const problems: string[] = [];
  if (cfg.mockRounds && chainId !== MOCK_CHAIN_ID)
    problems.push(
      `MOCK_ROUNDS=true needs the local anvil chain (${MOCK_CHAIN_ID}); this RPC serves chain ${chainId}`,
    );
  if (chainId === LIVE_CHAIN_ID) {
    if (cfg.rpcUrl2 === undefined)
      problems.push(`RPC_URL_SECONDARY is required on chain ${LIVE_CHAIN_ID}`);
    else if (cfg.rpcUrl2 === cfg.rpcUrl)
      problems.push("RPC_URL_SECONDARY must be another RPC than RPC_URL");
    if (cfg.startBlock === undefined)
      problems.push(`START_BLOCK is required on chain ${LIVE_CHAIN_ID}`);
    if (cfg.maxFeeGwei === undefined)
      problems.push(`MAX_FEE_GWEI is required on chain ${LIVE_CHAIN_ID}`);
  }
  if (problems.length) throw new ConfigError(problems);
}
