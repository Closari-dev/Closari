import { createPublicClient, fallback, http, type PublicClient, type Transport } from "viem";
import { chainFor } from "../chains.ts";
import type { LiveConfig } from "../config.ts";

export function createReader(cfg: LiveConfig, transport?: Transport): PublicClient {
  // 20 calls in one request: the test network's gateway takes no larger batch.
  const node = (url: string) => http(url, { batch: { batchSize: 20 } });
  const nodes = cfg.fallbackRpcUrl
    ? fallback([node(cfg.rpcUrl), node(cfg.fallbackRpcUrl)])
    : node(cfg.rpcUrl);
  return createPublicClient({
    chain: chainFor(cfg),
    transport: transport ?? nodes,
    pollingInterval: 1000,
  }) as PublicClient;
}
