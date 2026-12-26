import { type Address, getAddress, zeroAddress } from "viem";
// By its path: Vite loads this file with its configuration, and would hand Node the package's TypeScript otherwise.
import { BASE } from "../../../../packages/core/src/chain.ts";

export type ChainId = typeof BASE.id | 31337;
export type LiveConfig = {
  mode: "live";
  apiUrl: string;
  chainId: ChainId;
  rpcUrl: string;
  /** Asked when `rpcUrl` gives no answer or refuses one: the public nodes of Base limit their rate. Asked first about a
   *  transaction, so it has to answer null for a hash that it does not know (chain/client.ts). */
  fallbackRpcUrl: string | null;
  factory: Address;
  explorerUrl: string | null;
  /** The test network's faucet: chain 31337 only, on the RPC's own origin (the one the CSP allows). */
  faucetUrl: string | null;
  builder: Address;
  walletConnectProjectId: string | null;
};
export type PaperConfig = { mode: "paper"; missing: string[] };
export type SiteConfig = LiveConfig | PaperConfig;
export type EnvLike = Record<string, string | undefined>;

export const REQUIRED_KEYS = [
  "VITE_CLOSARI_API_URL",
  "VITE_CLOSARI_CHAIN_ID",
  "VITE_CLOSARI_RPC_URL",
  "VITE_CLOSARI_FACTORY",
] as const;

function httpUrl(v: string | undefined): string | null {
  if (!v) return null;
  try {
    const u = new URL(v.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.href.includes("?") || u.href.includes("#")) return null;
    return u.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

const sameOrigin = (url: string | null, other: string): string | null =>
  url && new URL(url).origin === new URL(other).origin ? url : null;

function address(v: string | undefined): Address | null {
  if (!v) return null;
  try {
    return getAddress(v.trim());
  } catch {
    return null;
  }
}

function chainId(v: string | undefined): ChainId | null {
  const t = v?.trim();
  return t === String(BASE.id) ? BASE.id : t === "31337" ? 31337 : null;
}

export function parseConfig(env: EnvLike): SiteConfig {
  const apiUrl = httpUrl(env.VITE_CLOSARI_API_URL);
  const id = chainId(env.VITE_CLOSARI_CHAIN_ID);
  const rpcUrl = httpUrl(env.VITE_CLOSARI_RPC_URL);
  const factoryRaw = address(env.VITE_CLOSARI_FACTORY);
  const factory = factoryRaw === zeroAddress ? null : factoryRaw;
  const ok: Record<(typeof REQUIRED_KEYS)[number], boolean> = {
    VITE_CLOSARI_API_URL: apiUrl !== null,
    VITE_CLOSARI_CHAIN_ID: id !== null,
    VITE_CLOSARI_RPC_URL: rpcUrl !== null,
    VITE_CLOSARI_FACTORY: factory !== null,
  };
  const missing = REQUIRED_KEYS.filter((k) => !ok[k]);
  if (missing.length > 0 || !apiUrl || id === null || !rpcUrl || !factory) {
    return { mode: "paper", missing: [...missing] };
  }
  return {
    mode: "live",
    apiUrl,
    chainId: id,
    rpcUrl,
    fallbackRpcUrl: httpUrl(env.VITE_CLOSARI_RPC_FALLBACK_URL),
    factory,
    explorerUrl:
      httpUrl(env.VITE_CLOSARI_EXPLORER_URL) ?? (id === BASE.id ? BASE.explorerUrl : null),
    faucetUrl: id === 31337 ? sameOrigin(httpUrl(env.VITE_CLOSARI_FAUCET_URL), rpcUrl) : null,
    builder: address(env.VITE_CLOSARI_BUILDER) ?? zeroAddress,
    walletConnectProjectId: env.VITE_WALLETCONNECT_PROJECT_ID?.trim() || null,
  };
}
