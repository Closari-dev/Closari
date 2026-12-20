import { createPublicClient, http, type PublicClient, type Transport } from "viem";
import { chainFor } from "../chains.ts";
import type { LiveConfig } from "../config.ts";

export function createReader(cfg: LiveConfig, transport?: Transport): PublicClient {
  return createPublicClient({
    chain: chainFor(cfg),
    transport: transport ?? http(cfg.rpcUrl, { batch: true }),
    pollingInterval: 1000,
  }) as PublicClient;
}
