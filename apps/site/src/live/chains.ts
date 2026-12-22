import { type Chain, defineChain } from "viem";
import type { ChainId, LiveConfig } from "./config.ts";

export const CHAIN_NAMES: Readonly<Record<ChainId, string>> = {
  4663: "Robinhood Chain",
  31337: "Closari test network",
};

export function chainFor(cfg: LiveConfig): Chain {
  return defineChain({
    id: cfg.chainId,
    name: CHAIN_NAMES[cfg.chainId],
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
    blockExplorers: cfg.explorerUrl
      ? { default: { name: "Explorer", url: cfg.explorerUrl } }
      : undefined,
  });
}

export function networkLabel(cfg: LiveConfig): string {
  return cfg.chainId === 31337 ? "Test network \u00b7 test tokens" : CHAIN_NAMES[cfg.chainId];
}
