import { createPublicClient, http, type PublicClient, type Transport } from "viem";
import { chainFor } from "../chains.ts";
import type { LiveConfig } from "../config.ts";

export function createReader(cfg: LiveConfig, transport?: Transport): PublicClient {
  return createPublicClient({
    chain: chainFor(cfg),
    // 20 calls in one request: the test network's gateway takes no larger batch.
    transport: transport ?? http(cfg.rpcUrl, { batch: { batchSize: 20 } }),
    pollingInterval: 1000,
  }) as PublicClient;
}
