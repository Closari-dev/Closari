// `main.ts --check [chain id]`: see packages/service/src/check.ts.
import { steps } from "@closari/core";
import {
  CheckFailure,
  checkChain,
  checkHeartbeat,
  checkLogs,
  checkReceipts,
  checkWallet,
  checkWebhooks,
  LIVE_CHAIN_ID,
  resolveStocks,
  runCheck,
  wantedChain,
} from "@closari/service";
import { privateKeyToAddress } from "viem/accounts";
import { assertChain, loadConfig, reserveOf } from "./config.ts";
import { discoveryFilters } from "./discovery.ts";

export function checkKeeper(
  env: Record<string, string | undefined>,
  argv: readonly string[],
  write?: (line: string) => void,
): Promise<0 | 1> {
  return runCheck(
    "keeper",
    async (check) => {
      const cfg = await check.part("the settings", () => {
        const wanted = wantedChain(argv);
        const c = loadConfig(env);
        if (wanted !== undefined) assertChain(c, wanted);
        // The indexer needs it too: a key in the wrong file is a key too many.
        if (env.DATABASE_URL) throw new CheckFailure("DATABASE_URL is not the keeper's");
        return { ...c, wanted };
      });
      if (!cfg) return;
      const chain = await checkChain(check, {
        ...cfg,
        needsSecond: true,
      });
      await checkWebhooks(check, cfg.alertWebhooks, cfg.wanted ?? chain?.chainId);
      checkHeartbeat(check, cfg.heartbeatUrl);
      if (!chain) return;
      const second = cfg.txRpc === "secondary" && cfg.rpcUrl2;
      await checkReceipts(
        check,
        second ? "RPC_URL_SECONDARY" : "RPC_URL",
        second || cfg.rpcUrl,
        second
          ? "Take another node, or TX_RPC=primary when RPC_URL serves them."
          : "Set TX_RPC=secondary when RPC_URL_SECONDARY serves them.",
      );
      await checkLogs(check, {
        rpcUrl: cfg.rpcUrl,
        filters: discoveryFilters(chain.contracts),
        startBlock: cfg.startBlock ?? 0n,
        span: cfg.logChunkBlocks,
        maxAddresses: cfg.logAddressesMax,
      });
      if (cfg.wanted === undefined)
        await check.part("the settings for this chain", () => {
          assertChain(cfg, chain.chainId);
          return true;
        });
      const reserve = reserveOf(cfg, chain.chainId);
      const live = chain.chainId === LIVE_CHAIN_ID;
      // What each address of TOKENS stands for: on the live chain a view of a stock that core knows.
      const stocks = cfg.tokens
        ? await check.part("the stocks behind TOKENS", async (note) => {
            const named = (cfg.tokens ?? []).map((address) => ({ address }));
            const found = await resolveStocks(
              chain.client,
              chain.chainId,
              chain.contracts.allowList,
              named,
            );
            for (const [view, token] of found) if (view !== token) note(`${view} is ${token}`);
            return found;
          })
        : undefined;
      const checks = steps.stepChecksOf(chain.chainId);
      if (live && stocks)
        await check.part("the known ex-days of TOKENS", (note) => {
          const none = [...stocks.values()].filter((t) => !steps.stepCheckOf(t, checks));
          if (none.length)
            throw new CheckFailure(
              `packages/core/src/calendar/steps.ts does not say how far they were checked for ${none.join(", ")}`,
            );
          for (const t of stocks.values()) {
            const c = steps.stepCheckOf(t, checks);
            if (c) note(`${c.ticker} until ${c.checkedUntil}`);
          }
          return true;
        });
      else if (live && !cfg.tokens)
        check.notice("TOKENS is not set, so the known ex-days are not compared with the stocks");
      await checkWallet(check, {
        what: "gas money of",
        client: chain.client,
        address: privateKeyToAddress(cfg.privateKey),
        least: live ? reserve : 1n,
        // At the reserve itself it pays nobody any more. Twice as much leaves room for that.
        better: live ? 2n * reserve : undefined,
      });
    },
    { write },
  );
}
