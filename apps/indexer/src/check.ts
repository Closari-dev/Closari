// `main.ts --check [chain id]`: see packages/service/src/check.ts.
import { checkDatabase } from "@closari/db";
import {
  CheckFailure,
  checkChain,
  checkHeartbeat,
  checkWebhooks,
  discoverAll,
  LIVE_CHAIN_ID,
  runCheck,
  wantedChain,
} from "@closari/service";
import { loadIndexerConfig } from "./config.ts";
import { decideArchive, StartupError } from "./indexer.ts";
import { probeArchive } from "./reader.ts";
import { assetsConfigPath, loadAssetsConfig } from "./tickers.ts";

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
        await check.part("staking, USDG and CLSR", () => discoverAll(chain.client, cfg.factory));
        await check.part("old state on RPC_URL (settlement records, level 3)", async (note) => {
          // The start-up believes RPC_ARCHIVE; here the node is asked in any case.
          const probe = () => probeArchive(chain.client, cfg.startBlock);
          if (cfg.rpcArchive === true && !(await probe()))
            throw new CheckFailure("RPC_ARCHIVE is true, but the node does not serve old state");
          const archive = await decideArchive({
            override: cfg.rpcArchive,
            chainId: chain.chainId,
            probe,
            log: () => {},
            attempts: 2,
          }).catch((e) => {
            throw e instanceof StartupError ? new CheckFailure(e.message) : e;
          });
          note(archive ? "served" : "not served, RPC_ARCHIVE is false");
          return true;
        });
        await check.part("the list of assets", (note) => {
          const list = loadAssetsConfig(cfg.assetsConfig ?? assetsConfigPath(chain.chainId));
          if (list.size === 0 && chain.chainId === LIVE_CHAIN_ID)
            throw new CheckFailure("the file is missing or names no token");
          note(`${list.size} tokens`);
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
