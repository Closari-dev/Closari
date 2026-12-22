// `main.ts --check [chain id]`: see packages/service/src/check.ts.
import {
  CheckFailure,
  checkChain,
  checkWallet,
  checkWebhooks,
  LIVE_CHAIN_ID,
  runCheck,
  wantedChain,
} from "@closari/service";
import { privateKeyToAddress } from "viem/accounts";
import { assertChain, loadConfig, reserveOf } from "./config.ts";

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
      if (!chain) return;
      if (cfg.wanted === undefined)
        await check.part("the settings for this chain", () => {
          assertChain(cfg, chain.chainId);
          return true;
        });
      await checkWallet(check, {
        what: "gas money of",
        client: chain.client,
        address: privateKeyToAddress(cfg.privateKey),
        least: chain.chainId === LIVE_CHAIN_ID ? reserveOf(cfg, chain.chainId) : 1n,
      });
    },
    { write },
  );
}
