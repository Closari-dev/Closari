import { BASE } from "@closari/core/chain";
import { type Chain, defineChain } from "viem";
import type { ChainId, LiveConfig } from "./config.ts";

export const CHAIN_NAMES: Readonly<Record<ChainId, string>> = {
  [BASE.id]: BASE.name,
  31337: "Closari test network",
};

/** The nodes of this build, in the order in which they are asked. */
export const rpcUrls = (cfg: Pick<LiveConfig, "rpcUrl" | "fallbackRpcUrl">): string[] =>
  cfg.fallbackRpcUrl ? [cfg.rpcUrl, cfg.fallbackRpcUrl] : [cfg.rpcUrl];

export function chainFor(cfg: LiveConfig): Chain {
  return defineChain({
    id: cfg.chainId,
    name: CHAIN_NAMES[cfg.chainId],
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: rpcUrls(cfg) } },
    blockExplorers: cfg.explorerUrl
      ? { default: { name: "Explorer", url: cfg.explorerUrl } }
      : undefined,
  });
}

export function networkLabel(cfg: LiveConfig): string {
  return cfg.chainId === 31337 ? "Test network" : CHAIN_NAMES[cfg.chainId];
}
