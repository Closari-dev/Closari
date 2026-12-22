import { RateLimiter } from "@closari/api/limits";
import { connectRead, discoverAll, type Logger } from "@closari/service";
import { requireTestChain } from "./chain.ts";
import type { TestnetConfig } from "./config.ts";
import { DayCount } from "./day-count.ts";
import { Faucet } from "./faucet.ts";
import { FaucetStore } from "./faucet-store.ts";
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
  let faucet: Faucet | null = null;
  if (cfg.faucetPrivateKey) {
    const genesis = await client.getBlock({ blockNumber: 0n });
    if (!cfg.faucetStateFile)
      o.log("warn", "FAUCET_STATE_FILE is not set: a restart opens the faucet's day again");
    const store = new FaucetStore({
      file: cfg.faucetStateFile,
      secret: cfg.faucetPrivateKey,
      chain: genesis.hash,
      dailyMax: cfg.faucetDailyMax,
      now,
      onUnreadable: (error) => o.log("warn", "the faucet's state file cannot be read", { error }),
    });
    faucet = new Faucet({
      node,
      key: cfg.faucetPrivateKey,
      usdg: contracts.usdg,
      store,
      log: o.log,
    });
  }
  return {
    cfg,
    faucet,
    limiter,
    log: o.log,
    rpc: {
      cfg,
      node,
      gate: new Gate(cfg.maxInflight),
      limiter,
      days: new DayCount(now),
      targets: new Targets(contracts, node),
      log: o.log,
      now,
    },
  };
}
