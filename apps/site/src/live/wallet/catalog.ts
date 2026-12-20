import type { Discovered } from "./discovery.ts";

export type CatalogEntry = {
  id: string;
  /** The wallet's own name. */
  name: string;
  /** EIP-6963 rdns values that identify it. Empty when none is verified. */
  rdns: readonly string[];
  /** The official download page (https). */
  installUrl: string;
  /** Opens a page inside the wallet's in-app browser, when the wallet publishes such a link. */
  mobileDeepLink: ((pageUrl: string) => string) | null;
};

const enc = encodeURIComponent;
const bare = (pageUrl: string) => pageUrl.replace(/^https?:\/\//, "");
const originOf = (pageUrl: string) => {
  try {
    return new URL(pageUrl).origin;
  } catch {
    return pageUrl;
  }
};

export const WALLET_CATALOG: readonly CatalogEntry[] = [
  {
    id: "robinhood",
    name: "Robinhood Wallet",
    rdns: [],
    installUrl: "https://robinhood.com/us/en/support/articles/robinhood-wallet",
    mobileDeepLink: null,
  },
  {
    id: "metamask",
    name: "MetaMask",
    rdns: ["io.metamask"],
    installUrl: "https://metamask.com/download",
    mobileDeepLink: (u) => `https://link.metamask.io/dapp/${bare(u)}`,
  },
  {
    id: "coinbase",
    name: "Coinbase Wallet",
    rdns: ["com.coinbase"],
    installUrl: "https://www.coinbase.com/wallet",
    mobileDeepLink: (u) => `https://go.cb-w.com/dapp?cb_url=${enc(u)}`,
  },
  {
    id: "rabby",
    name: "Rabby",
    rdns: ["io.rabby"],
    installUrl: "https://rabby.io/",
    mobileDeepLink: null,
  },
  {
    id: "trust",
    name: "Trust Wallet",
    rdns: ["com.trustwallet.app"],
    installUrl: "https://trustwallet.com/download",
    mobileDeepLink: (u) => `https://link.trustwallet.com/open_url?coin_id=60&url=${enc(u)}`,
  },
  {
    id: "safepal",
    name: "SafePal",
    rdns: [],
    installUrl: "https://www.safepal.com/extension",
    mobileDeepLink: null,
  },
  {
    id: "okx",
    name: "OKX Wallet",
    rdns: [],
    installUrl: "https://web3.okx.com/download",
    mobileDeepLink: null,
  },
  {
    id: "phantom",
    name: "Phantom",
    rdns: [],
    installUrl: "https://phantom.com/download",
    mobileDeepLink: (u) => `https://phantom.app/ul/browse/${enc(u)}?ref=${enc(originOf(u))}`,
  },
];

export type WalletRow =
  | { kind: "catalog"; entry: CatalogEntry; detected: Discovered | null }
  | { kind: "other"; detected: Discovered };
export type WalletList = { rows: WalletRow[]; others: WalletRow[]; walletConnect: boolean };

export function walletList(
  detected: readonly Discovered[],
  opts: { walletConnectAvailable: boolean },
): WalletList {
  const taken = new Map<string, Discovered>();
  const others: WalletRow[] = [];
  for (const d of detected) {
    const rdns = d.info.rdns.toLowerCase();
    const entry = WALLET_CATALOG.find((e) => e.rdns.some((r) => r.toLowerCase() === rdns));
    if (!entry) others.push({ kind: "other", detected: d });
    else if (!taken.has(entry.id)) taken.set(entry.id, d);
  }
  const all: WalletRow[] = WALLET_CATALOG.map((entry) => ({
    kind: "catalog",
    entry,
    detected: taken.get(entry.id) ?? null,
  }));
  const rows = [...all.filter((r) => r.detected), ...all.filter((r) => !r.detected)];
  return { rows, others, walletConnect: opts.walletConnectAvailable };
}
