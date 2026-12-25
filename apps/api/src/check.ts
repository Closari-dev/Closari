// `main.ts --check [chain id]`: see packages/service/src/check.ts.
import { checkDatabase } from "@closari/db";
import {
  CheckFailure,
  checkChain,
  checkReceipts,
  checkStaking,
  checkWallet,
  checkWebhooks,
  LIVE_CHAIN_ID,
  runCheck,
  wantedChain,
} from "@closari/service";
import { privateKeyToAddress } from "viem/accounts";
import { assertLiveSettings, loadApiConfig } from "./config.ts";

export function checkApi(
  env: Record<string, string | undefined>,
  argv: readonly string[],
  write?: (line: string) => void,
): Promise<0 | 1> {
  return runCheck(
    "api",
    async (check) => {
      const cfg = await check.part("the settings", () => {
        const c = { ...loadApiConfig(env), wanted: wantedChain(argv) };
        if (c.wanted === LIVE_CHAIN_ID) {
          const problems: string[] = [];
          if (c.relayPublicTestAccounts)
            problems.push("RELAY_PUBLIC_TEST_ACCOUNTS must not be set on the live chain");
          if (c.relayerPrivateKey && c.maxFeeGwei === undefined)
            problems.push("MAX_FEE_GWEI is not set, so the relayer pays any price");
          if (c.geofenceMode !== "strict")
            problems.push(
              "GEOFENCE_MODE is not strict, so the API will not start on the live chain",
            );
          if (problems.length) throw new CheckFailure(problems.join("; "));
        }
        return c;
      });
      if (!cfg) return;
      // The API reads through one RPC.
      const chain = await checkChain(check, {
        rpcUrl: cfg.rpcUrl,
        needsSecond: false,
        factory: cfg.factory,
        wanted: cfg.wanted,
      });
      // Without the chain id on the command line the settings part cannot know the chain.
      if (chain && cfg.wanted === undefined && chain.chainId === LIVE_CHAIN_ID)
        await check.part("the settings for this chain", () => {
          assertLiveSettings(cfg, chain.chainId);
          return true;
        });
      if (chain) await checkStaking(check, chain.client, cfg.factory);
      await checkDatabase(check, {
        url: cfg.databaseUrl,
        service: "api",
        deployment: chain && { chainId: chain.chainId, factory: cfg.factory },
      });
      await checkWebhooks(check, cfg.alertWebhooks, cfg.wanted ?? chain?.chainId);
      // The API has one RPC: a relay whose receipt it cannot ask for would stay open, and hold its share of the limits.
      if (chain && cfg.relayEnabled && cfg.relayerPrivateKey)
        await checkReceipts(check, "RPC_URL", cfg.rpcUrl, "Take another node for the API.");
      if (chain && cfg.relayEnabled && cfg.relayerPrivateKey)
        await checkWallet(check, {
          what: "gas money of the relayer",
          client: chain.client,
          address: privateKeyToAddress(cfg.relayerPrivateKey),
          least: cfg.relayMinBalanceWei ?? 1n,
        });
    },
    { write },
  );
}
