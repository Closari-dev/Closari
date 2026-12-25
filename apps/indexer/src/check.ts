// `main.ts --check [chain id]`: see packages/service/src/check.ts.
import { checkDatabase } from "@closari/db";
import {
  CheckFailure,
  checkChain,
  checkHeartbeat,
  checkLogs,
  checkStaking,
  checkWebhooks,
  LIVE_CHAIN_ID,
  launchViews,
  probeArchive,
  resolveStocks,
  runCheck,
  servesReceipts,
  wantedChain,
} from "@closari/service";
import { createPublicClient, http } from "viem";
import { loadIndexerConfig } from "./config.ts";
import { logFilters } from "./events.ts";
import { decideArchive, StartupError } from "./indexer.ts";
import { assetsOf } from "./tickers.ts";

export function checkIndexer(
  env: Record<string, string | undefined>,
  argv: readonly string[],
  write?: (line: string) => void,
): Promise<0 | 1> {
  return runCheck(
    "indexer",
    async (check) => {
      const cfg = await check.part("the settings", () => {
        const c = { ...loadIndexerConfig(env), wanted: wantedChain(argv) };
        if (c.wanted === LIVE_CHAIN_ID) {
          const problems: string[] = [];
          if (!c.launchDate) problems.push("LAUNCH_DATE is not set");
          if (!c.timelockFinalDelayBy) problems.push("TIMELOCK_FINAL_DELAY_BY is not set");
          if (problems.length) throw new CheckFailure(problems.join("; "));
        }
        return c;
      });
      if (!cfg) return;
      const chain = await checkChain(check, {
        rpcUrl: cfg.rpcUrl,
        rpcUrl2: cfg.rpcUrl2,
        needsSecond: true,
        factory: cfg.factory,
        startBlock: cfg.startBlock,
        wanted: cfg.wanted,
      });
      if (chain) {
        const contracts = await checkStaking(check, chain.client, cfg.factory);
        if (contracts)
          await checkLogs(check, {
            ...cfg,
            filters: logFilters(contracts),
            maxAddresses: cfg.logAddressesMax,
            span: cfg.logSpanInitial,
          });
        await check.part("old state (settlement records, level 3)", async (note) => {
          let from: string | undefined;
          // The start-up believes RPC_ARCHIVE; here the nodes are asked in any case. RPC_URL has to say in words that this
          // build knows that it has forgotten: the second one is asked only then.
          const probe = async () => {
            for (const [name, url] of [
              ["RPC_URL", cfg.rpcUrl],
              ["RPC_URL_SECONDARY", cfg.rpcUrl2],
            ] as const) {
              if (!url) continue;
              const client = createPublicClient({ transport: http(url, { timeout: 8_000 }) });
              if (!(await probeArchive(client, cfg.startBlock))) continue;
              from = name;
              return true;
            }
            return false;
          };
          if (cfg.rpcArchive === true && !(await probe()))
            throw new CheckFailure("RPC_ARCHIVE is true, but no RPC serves old state");
          const archive = await decideArchive({
            override: cfg.rpcArchive,
            chainId: chain.chainId,
            probe,
            log: () => {},
            attempts: 2,
          }).catch((e) => {
            throw e instanceof StartupError ? new CheckFailure(e.message) : e;
          });
          note(archive ? `served by ${from}` : "not served, RPC_ARCHIVE is false");
          return true;
        });
        // Who settled, who voided and what it cost is read from the transaction; either RPC may have it.
        await check.part("receipts", async (note) => {
          for (const [name, url] of [
            ["RPC_URL", cfg.rpcUrl],
            ["RPC_URL_SECONDARY", cfg.rpcUrl2],
          ] as const) {
            if (!url || !(await servesReceipts(url).catch(() => false))) continue;
            note(`served by ${name}`);
            return true;
          }
          throw new CheckFailure(
            "no RPC answers null for a transaction that it does not know, so none can say that there is no receipt",
          );
        });
        await check.part("the list of assets", async (note) => {
          const list = assetsOf(chain.chainId, cfg.assetsConfig);
          if (list.size === 0 && chain.chainId === LIVE_CHAIN_ID)
            throw new CheckFailure("the file is missing or names no token");
          note(`${list.size} names`);
          if (chain.chainId === LIVE_CHAIN_ID) {
            const views = launchViews();
            await resolveStocks(chain.client, chain.chainId, chain.contracts.allowList, views);
            note(
              views.length ? `${views.length} views are what core says` : "core names no view yet",
            );
          }
          return true;
        });
      }
      await checkDatabase(check, {
        url: cfg.databaseUrl,
        service: "indexer",
        deployment: chain && {
          chainId: chain.chainId,
          factory: cfg.factory,
          startBlock: cfg.startBlock,
        },
      });
      await checkWebhooks(check, cfg.alertWebhooks, cfg.wanted ?? chain?.chainId);
      checkHeartbeat(check, cfg.heartbeatUrl);
    },
    { write },
  );
}
