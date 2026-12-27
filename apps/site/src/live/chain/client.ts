import { createPublicClient, fallback, http, type PublicClient, type Transport } from "viem";
import { chainFor } from "../chains.ts";
import type { LiveConfig } from "../config.ts";
import { askAgain, isPutOff, NODE_PATIENCE, type OnWait, type Patience } from "./patience.ts";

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

function nodesOf(cfg: LiveConfig): Transport {
  // 20 calls in one request: the test network's gateway takes no larger batch.
  const node = (url: string) => http(url, { batch: { batchSize: 20 } });
  return cfg.fallbackRpcUrl ? byKind(node(cfg.rpcUrl), node(cfg.fallbackRpcUrl)) : node(cfg.rpcUrl);
}

export function createReader(cfg: LiveConfig, transport?: Transport): PublicClient {
  return createPublicClient({
    chain: chainFor(cfg),
    transport: transport ?? nodesOf(cfg),
    pollingInterval: 1000,
  }) as PublicClient;
}

/**
 * The reader of the actions: a call that the nodes put off is made again until they answer or the patience ends. The
 * pages' own reads use the plain reader, show a failure at once and are repeated by the page. Questions about a
 * transaction are left as they are: tx/send.ts goes on asking for those.
 */
export function createPatientReader(
  cfg: LiveConfig,
  onWait: OnWait,
  patience: Patience = NODE_PATIENCE,
): PublicClient {
  const nodes = nodesOf(cfg);
  const patient: Transport = (o) => {
    const t = nodes(o);
    const request = (args: { method: string }, options?: unknown) => {
      const ask = () => t.request(args as never, options as never);
      return BY_HASH.has(args.method)
        ? ask()
        : askAgain(ask, { isLater: isPutOff, onWait, patience });
    };
    return { ...t, request: request as typeof t.request };
  };
  return createReader(cfg, patient);
}
