import { RateLimiter } from "@closari/api/limits";
import { connectRead, discoverAll, type Logger } from "@closari/service";
import { requireTestChain } from "./chain.ts";
import type { TestnetConfig } from "./config.ts";
import type { ServerDeps } from "./server.ts";
import { Targets } from "./targets.ts";
import { Gate, Upstream } from "./upstream.ts";

/** Checks the chain, finds the contracts from the factory, and wires the routes. Refuses any chain but 31337. */
export async function openTestnet(
  cfg: TestnetConfig,
  o: { log: Logger; now?: () => number },
): Promise<ServerDeps> {
  const now = o.now ?? Date.now;
  const node = new Upstream(cfg.rpcUrl);
  await requireTestChain(node);
  const { client } = await connectRead({ rpcUrl: cfg.rpcUrl, rpcBatchSize: 20 });
  const contracts = await discoverAll(client, cfg.factory);
  const limiter = new RateLimiter(now);
  return {
    cfg,
    faucet: null,
    limiter,
    log: o.log,
    rpc: {
      cfg,
      node,
      gate: new Gate(cfg.maxInflight),
      limiter,
      targets: new Targets(contracts, node),
      log: o.log,
      now,
    },
  };
}
