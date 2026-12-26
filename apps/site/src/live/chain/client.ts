import { createPublicClient, fallback, http, type PublicClient, type Transport } from "viem";
import { chainFor } from "../chains.ts";
import type { LiveConfig } from "../config.ts";

const BY_HASH: ReadonlySet<string> = new Set([
  "eth_getTransactionReceipt",
  "eth_getTransactionByHash",
]);
/** Two nodes, each the other's stand-in. The first is asked first about the state, the second about a transaction: on Base the
 *  first is base-rpc.publicnode.com, which refuses a hash that it does not know yet (HTTP 403), as every hash is for a moment. */
function byKind(first: Transport, second: Transport): Transport {
  const state = fallback([first, second]);
  const transaction = fallback([second, first]);
  return (o) => {
    const [s, t] = [state(o), transaction(o)];
    const request = (args: { method: string }, options?: unknown) =>
      (BY_HASH.has(args.method) ? t : s).request(args as never, options as never);
    return { ...s, request: request as typeof s.request };
  };
}

export function createReader(cfg: LiveConfig, transport?: Transport): PublicClient {
  // 20 calls in one request: the test network's gateway takes no larger batch.
  const node = (url: string) => http(url, { batch: { batchSize: 20 } });
  const nodes = cfg.fallbackRpcUrl
    ? byKind(node(cfg.rpcUrl), node(cfg.fallbackRpcUrl))
    : node(cfg.rpcUrl);
  return createPublicClient({
    chain: chainFor(cfg),
    transport: transport ?? nodes,
    pollingInterval: 1000,
  }) as PublicClient;
}
