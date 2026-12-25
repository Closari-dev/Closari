import { BASE } from "@closari/core/chain";
import { type EnvLike, parseConfig, REQUIRED_KEYS, type SiteConfig } from "./config.ts";

// Vite replaces each `import.meta.env.VITE_…` read with its build-time value. When a required key is
// absent the condition folds to false, parseConfig (and viem with it) drops out of the paper entry
// chunk, and the paper build keeps today's bundle.
export const siteConfig: SiteConfig =
  import.meta.env.VITE_CLOSARI_API_URL &&
  import.meta.env.VITE_CLOSARI_CHAIN_ID &&
  import.meta.env.VITE_CLOSARI_RPC_URL &&
  import.meta.env.VITE_CLOSARI_FACTORY
    ? parseConfig(import.meta.env as unknown as EnvLike)
    : {
        mode: "paper",
        missing: REQUIRED_KEYS.filter((k) => !(import.meta.env as unknown as EnvLike)[k]?.trim()),
      };

/** Which site this build is: the paper demo, the live site on the test network, or the one on Base. */
export type Site = "paper" | "testnet" | "mainnet";
export const SITE: Site =
  siteConfig.mode === "paper" ? "paper" : siteConfig.chainId === BASE.id ? "mainnet" : "testnet";

/** The paper terminal: a live build gives /terminal to the live desk and keeps the paper one at /paper (spec B4). */
export const PAPER_DESK = siteConfig.mode === "live" ? "/paper/nvda" : "/terminal/nvda";

if (import.meta.env.DEV && siteConfig.mode === "paper") {
  console.info("Closari paper mode; live config missing or invalid:", siteConfig.missing);
}
