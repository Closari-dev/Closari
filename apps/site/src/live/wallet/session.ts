import {
  type Address,
  createWalletClient,
  custom,
  getAddress,
  toHex,
  type WalletClient,
} from "viem";
import { CHAIN_NAMES, chainFor, rpcUrls } from "../chains.ts";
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

export const NOT_SWITCHED =
  "The wallet is still on another network. Try again, or choose the network in the wallet.";

type Coded = { code?: unknown; cause?: unknown; data?: { originalError?: { code?: unknown } } };

function codesOf(e: unknown): unknown[] {
  if (typeof e !== "object" || e === null) return [];
  const x = e as Coded;
  const cause =
    typeof x.cause === "object" && x.cause !== null ? (x.cause as Coded).code : undefined;
  return [x.code, cause, x.data?.originalError?.code];
}

/** EIP-1193 "unauthorized": the wallet knows the site, and does not let it use this account (any more). */
const UNAUTHORIZED = 4100;
const NOT_ALLOWED =
  "The wallet does not allow this site to use that account. Check the account at the top of the page and try again, or connect the wallet anew.";
/** What needs the account's permission. Reads and the chain's methods do not. */
const NEEDS_ACCOUNT: ReadonlySet<string> = new Set(["eth_sendTransaction", "eth_signTypedData_v4"]);

/**
 * The wallet's provider, which asks for the permission again when the wallet refuses the account. The permission can be gone
 * although the wallet still names the account: it was taken back, ran out, or another account is chosen in the wallet. The
 * same request goes out again only if the wallet then names the same account. A request that was refused with this code was
 * never shown to the person, so nothing is signed or sent twice.
 */
export function askingAgain(
  provider: Eip1193,
  account: string,
  /** The wallet allows other accounts only: the page should show the one it has now. */
  onOthers: (accounts: unknown[]) => void = () => {},
): Pick<Eip1193, "request"> {
  const allowed = async (): Promise<boolean> => {
    const list = await provider.request({ method: "eth_accounts" });
    if (!Array.isArray(list) || list.length === 0) return false;
    if (list.some((x) => typeof x === "string" && x.toLowerCase() === account.toLowerCase()))
      return true;
    onOthers(list);
    return false;
  };
  return {
    async request(args) {
      try {
        return await provider.request(args);
      } catch (e) {
        if (!codesOf(e).includes(UNAUTHORIZED) || !NEEDS_ACCOUNT.has(args.method)) throw e;
        // A wallet that believes the site is connected answers the first one without asking anybody. The second one always
        // opens its list of accounts.
        for (const ask of [
          { method: "eth_requestAccounts" },
          { method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] },
        ]) {
          await provider.request(ask);
          if (!(await allowed())) throw { code: UNAUTHORIZED, cause: e };
          try {
            return await provider.request(args);
          } catch (again) {
            if (!codesOf(again).includes(UNAUTHORIZED)) throw again;
          }
        }
        throw e;
      }
    },
  };
}

export function walletErrorText(e: unknown): string {
  const codes = codesOf(e);
  if (codes.includes(4001)) return "Cancelled in the wallet";
  if (codes.includes(UNAUTHORIZED)) return NOT_ALLOWED;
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

  function follow(provider: Eip1193, list: unknown) {
    if (active?.provider !== provider || !Array.isArray(list)) return;
    if (list.length === 0) return drop();
    try {
      set({ account: getAddress(list[0] as string) });
    } catch {
      // malformed account, ignore
    }
  }

  function attach(provider: Eip1193) {
    const live = () => active?.provider === provider;
    const onAccounts = (list: unknown) => follow(provider, list);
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
            rpcUrls: rpcUrls(cfg),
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

  /** A wallet can switch without telling the page, or say yes and stay where it is: after its yes it is asked. */
  async function checkChain(provider: Eip1193): Promise<void> {
    try {
      const chainId = Number(BigInt((await provider.request({ method: "eth_chainId" })) as string));
      if (active?.provider !== provider) return;
      set({ chainId, error: chainId === cfg.chainId ? null : NOT_SWITCHED });
    } catch {
      // the wallet's own message about the change is still to come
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
        if (!(await addTo(provider))) return;
      }
      await checkChain(provider);
    },
    async addChain() {
      return active ? addTo(active.provider) : false;
    },
    walletClient() {
      if (st.status !== "connected" || !st.account || !active) return null;
      const { provider } = active;
      return createWalletClient({
        account: st.account,
        chain: chainFor(cfg),
        transport: custom(askingAgain(provider, st.account, (list) => follow(provider, list))),
      });
    },
  };
}
