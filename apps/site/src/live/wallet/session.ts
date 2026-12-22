import {
  type Address,
  createWalletClient,
  custom,
  getAddress,
  toHex,
  type WalletClient,
} from "viem";
import { CHAIN_NAMES, chainFor } from "../chains.ts";
import type { LiveConfig } from "../config.ts";
import type { Discovered, Eip1193, WalletDiscovery } from "./discovery.ts";

export type SessionState = {
  status: "disconnected" | "connecting" | "connected";
  account: Address | null;
  chainId: number | null;
  walletName: string | null;
  error: string | null;
};
export type Session = {
  state(): SessionState;
  subscribe(fn: (s: SessionState) => void): () => void;
  connect(rdns: string): Promise<void>;
  reconnect(): Promise<void>;
  disconnect(): void;
  switchChain(): Promise<void>;
  /** Asks the wallet to add the configured chain with the site's public RPC URL. True once it did. */
  addChain(): Promise<boolean>;
  walletClient(): WalletClient | null;
};
export const STORAGE_KEY = "closari.wallet.rdns";

type Coded = { code?: unknown; cause?: unknown; data?: { originalError?: { code?: unknown } } };

function codesOf(e: unknown): unknown[] {
  if (typeof e !== "object" || e === null) return [];
  const x = e as Coded;
  const cause =
    typeof x.cause === "object" && x.cause !== null ? (x.cause as Coded).code : undefined;
  return [x.code, cause, x.data?.originalError?.code];
}

export function walletErrorText(e: unknown): string {
  const codes = codesOf(e);
  if (codes.includes(4001)) return "Cancelled in the wallet";
  if (codes.includes(4100)) return "The wallet has not authorised this site";
  if (codes.includes(-32002)) return "A request is already open in the wallet";
  return "The wallet could not complete the request";
}

const IDLE: SessionState = {
  status: "disconnected",
  account: null,
  chainId: null,
  walletName: null,
  error: null,
};

export function createSession(
  cfg: LiveConfig,
  discovery: WalletDiscovery,
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = globalThis.localStorage,
): Session {
  let st: SessionState = IDLE;
  let active: { provider: Eip1193; detach: () => void } | null = null;
  const subs = new Set<(s: SessionState) => void>();
  const set = (patch: Partial<SessionState>) => {
    st = { ...st, ...patch };
    for (const fn of [...subs]) fn(st);
  };
  const safe = (fn: () => void) => {
    try {
      fn();
    } catch {
      // storage unavailable
    }
  };

  let gen = 0;
  const detach = () => {
    active?.detach();
    active = null;
  };
  const drop = (error: string | null = null) => {
    gen++;
    detach();
    safe(() => storage.removeItem(STORAGE_KEY));
    set({ ...IDLE, error });
  };

  function attach(provider: Eip1193) {
    const live = () => active?.provider === provider;
    const onAccounts = (list: unknown) => {
      if (!live() || !Array.isArray(list)) return;
      if (list.length === 0) return drop();
      try {
        set({ account: getAddress(list[0] as string) });
      } catch {
        // malformed account, ignore
      }
    };
    const onChain = (hex: unknown) => {
      if (!live() || typeof hex !== "string") return;
      try {
        set({ chainId: Number(BigInt(hex)) });
      } catch {
        // malformed chain id, ignore
      }
    };
    const onDisconnect = () => {
      if (live()) drop();
    };
    provider.on?.("accountsChanged", onAccounts);
    provider.on?.("chainChanged", onChain);
    provider.on?.("disconnect", onDisconnect);
    active = {
      provider,
      detach: () => {
        provider.removeListener?.("accountsChanged", onAccounts);
        provider.removeListener?.("chainChanged", onChain);
        provider.removeListener?.("disconnect", onDisconnect);
      },
    };
  }

  async function establish(
    w: Discovered,
    method: "eth_requestAccounts" | "eth_accounts",
    my: number,
  ): Promise<"ok" | "empty" | "stale"> {
    const accounts = (await w.provider.request({ method })) as unknown;
    if (my !== gen) return "stale";
    if (!Array.isArray(accounts) || accounts.length === 0 || typeof accounts[0] !== "string") {
      return "empty";
    }
    const account = getAddress(accounts[0]);
    const chainId = Number(BigInt((await w.provider.request({ method: "eth_chainId" })) as string));
    if (my !== gen) return "stale";
    detach();
    attach(w.provider);
    safe(() => storage.setItem(STORAGE_KEY, w.info.rdns));
    set({ status: "connected", account, chainId, walletName: w.info.name, error: null });
    return "ok";
  }

  async function addTo(provider: Eip1193): Promise<boolean> {
    try {
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: toHex(cfg.chainId),
            chainName: CHAIN_NAMES[cfg.chainId],
            nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
            rpcUrls: [cfg.rpcUrl],
            blockExplorerUrls: cfg.explorerUrl ? [cfg.explorerUrl] : undefined,
          },
        ],
      });
      set({ error: null });
      return true;
    } catch (e) {
      set({ error: walletErrorText(e) });
      return false;
    }
  }

  const find = (rdns: string) => discovery.list().find((w) => w.info.rdns === rdns);

  return {
    state: () => st,
    subscribe(fn) {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
    async connect(rdns) {
      if (st.status === "connecting") return;
      const my = ++gen;
      const w = find(rdns);
      if (!w) return drop("The wallet could not complete the request");
      set({ status: "connecting", error: null });
      try {
        const r = await establish(w, "eth_requestAccounts", my);
        if (r === "empty" && my === gen) drop("The wallet could not complete the request");
      } catch (e) {
        if (my === gen) drop(walletErrorText(e));
      }
    },
    async reconnect() {
      let rdns: string | null = null;
      safe(() => {
        rdns = storage.getItem(STORAGE_KEY);
      });
      if (!rdns || st.status !== "disconnected") return;
      const my = ++gen;
      if (discovery.list().length === 0) {
        await new Promise<void>((resolve) => {
          const off = discovery.subscribe(() => {
            off();
            clearTimeout(timer);
            resolve();
          });
          const timer = setTimeout(() => {
            off();
            resolve();
          }, 500);
        });
        if (my !== gen) return;
      }
      const w = find(rdns);
      if (!w) return;
      try {
        await establish(w, "eth_accounts", my);
      } catch {
        // stay disconnected; reconnect never prompts
      }
    },
    disconnect() {
      drop();
    },
    async switchChain() {
      const provider = active?.provider;
      if (!provider) return;
      const chainId = toHex(cfg.chainId);
      try {
        await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
      } catch (e) {
        if (!codesOf(e).includes(4902)) return set({ error: walletErrorText(e) });
        await addTo(provider);
      }
    },
    async addChain() {
      return active ? addTo(active.provider) : false;
    },
    walletClient() {
      if (st.status !== "connected" || !st.account || !active) return null;
      return createWalletClient({
        account: st.account,
        chain: chainFor(cfg),
        transport: custom(active.provider),
      });
    },
  };
}
