import { describe, expect, test } from "bun:test";
import type { Address } from "viem";
import type { LiveConfig } from "../../src/live/config.ts";
import type { Discovered, Eip1193, WalletDiscovery } from "../../src/live/wallet/discovery.ts";
import {
  askingAgain,
  createSession,
  NOT_SWITCHED,
  STORAGE_KEY,
  walletErrorText,
} from "../../src/live/wallet/session.ts";

const cfg: LiveConfig = {
  mode: "live",
  apiUrl: "http://127.0.0.1:18702",
  chainId: 31337,
  rpcUrl: "http://127.0.0.1:18701",
  fallbackRpcUrl: null,
  factory: "0x0000000000000000000000000000000000000001",
  explorerUrl: null,
  faucetUrl: null,
  builder: "0x0000000000000000000000000000000000000002",
  walletConnectProjectId: null,
};
const LOWER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
const CHECKSUM = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

type Handler = (params?: unknown) => unknown;
function fakeProvider(handlers: Record<string, Handler>) {
  const calls: { method: string; params?: unknown }[] = [];
  const ls = new Map<string, Set<(...a: never[]) => void>>();
  const provider: Eip1193 = {
    request: async (a) => {
      calls.push(a);
      const h = handlers[a.method];
      if (!h) throw new Error(`no handler ${a.method}`);
      return h(a.params);
    },
    on: (e, fn) => {
      if (!ls.has(e)) ls.set(e, new Set());
      ls.get(e)?.add(fn);
    },
    removeListener: (e, fn) => {
      ls.get(e)?.delete(fn);
    },
  };
  const emit = (e: string, ...a: unknown[]) => {
    for (const fn of ls.get(e) ?? []) (fn as (...x: unknown[]) => void)(...a);
  };
  return { provider, calls, emit, listenerCount: (e: string) => ls.get(e)?.size ?? 0 };
}
function fakeDiscovery(list: Discovered[]): WalletDiscovery {
  return { list: () => list, subscribe: () => () => {}, refresh() {}, stop() {} };
}
const wallet = (provider: Eip1193): Discovered => ({
  info: { uuid: "u", name: "Test", icon: null, rdns: "io.test" },
  provider,
});
function memStore() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}
const happy = (): Record<string, Handler> => ({
  eth_requestAccounts: () => [LOWER],
  eth_accounts: () => [LOWER],
  eth_chainId: () => "0x7a69",
});

describe("session", () => {
  test("connect stores rdns and reports state", async () => {
    const f = fakeProvider(happy());
    const store = memStore();
    const s = createSession(cfg, fakeDiscovery([wallet(f.provider)]), store);
    await s.connect("io.test");
    expect(s.state()).toMatchObject({
      status: "connected",
      account: CHECKSUM as Address,
      chainId: 31337,
      walletName: "Test",
      error: null,
    });
    expect(store.m.get(STORAGE_KEY)).toBe("io.test");
    expect(s.walletClient()?.account?.address).toBe(CHECKSUM);
  });
  test("reconnect uses eth_accounts only", async () => {
    const f = fakeProvider(happy());
    const store = memStore();
    store.m.set(STORAGE_KEY, "io.test");
    const s = createSession(cfg, fakeDiscovery([wallet(f.provider)]), store);
    await s.reconnect();
    expect(s.state().status).toBe("connected");
    expect(f.calls.map((c) => c.method)).not.toContain("eth_requestAccounts");
    expect(f.calls.map((c) => c.method)).toContain("eth_accounts");
  });
  test("reconnect with no accounts does nothing", async () => {
    const f = fakeProvider({ ...happy(), eth_accounts: () => [] });
    const store = memStore();
    store.m.set(STORAGE_KEY, "io.test");
    const s = createSession(cfg, fakeDiscovery([wallet(f.provider)]), store);
    await s.reconnect();
    expect(s.state().status).toBe("disconnected");
  });
  test("accountsChanged empty disconnects; chainChanged updates", async () => {
    const f = fakeProvider(happy());
    const store = memStore();
    const s = createSession(cfg, fakeDiscovery([wallet(f.provider)]), store);
    await s.connect("io.test");
    f.emit("chainChanged", "0x1");
    expect(s.state().chainId).toBe(1);
    f.emit("accountsChanged", []);
    expect(s.state().status).toBe("disconnected");
    expect(store.m.has(STORAGE_KEY)).toBe(false);
    expect(f.listenerCount("chainChanged")).toBe(0);
    expect(s.walletClient()).toBeNull();
  });
  test("switchChain adds the chain on 4902", async () => {
    const f = fakeProvider({
      ...happy(),
      wallet_switchEthereumChain: () => {
        throw { code: 4902 };
      },
      wallet_addEthereumChain: () => null,
    });
    const s = createSession(cfg, fakeDiscovery([wallet(f.provider)]), memStore());
    await s.connect("io.test");
    await s.switchChain();
    const add = f.calls.find((c) => c.method === "wallet_addEthereumChain");
    expect(add?.params).toEqual([
      {
        chainId: "0x7a69",
        chainName: "Closari test network",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: [cfg.rpcUrl],
        blockExplorerUrls: undefined,
      },
    ]);
  });
  test("addChain gives the wallet the site's RPC URL, whatever chain it is on, and says how it went", async () => {
    let refuse = false;
    const f = fakeProvider({
      ...happy(),
      wallet_addEthereumChain: () => {
        if (refuse) throw { code: 4001 };
        return null;
      },
    });
    const s = createSession(cfg, fakeDiscovery([wallet(f.provider)]), memStore());
    expect(await s.addChain()).toBe(false); // no wallet yet
    await s.connect("io.test");
    expect(await s.addChain()).toBe(true);
    const add = f.calls.find((c) => c.method === "wallet_addEthereumChain");
    expect(add?.params).toMatchObject([{ chainId: "0x7a69", rpcUrls: [cfg.rpcUrl] }]);
    refuse = true;
    expect(await s.addChain()).toBe(false);
    expect(s.state().error).toBe("Cancelled in the wallet");
  });
  test("a switch that the wallet does not announce is seen, and one that did not happen is said", async () => {
    let chain = "0x1";
    let isObeying = false;
    const f = fakeProvider({
      ...happy(),
      eth_chainId: () => chain,
      wallet_switchEthereumChain: () => {
        if (isObeying) chain = "0x7a69";
        return null;
      },
    });
    const s = createSession(cfg, fakeDiscovery([wallet(f.provider)]), memStore());
    await s.connect("io.test");
    await s.switchChain();
    expect(s.state()).toMatchObject({ chainId: 1, error: NOT_SWITCHED });
    isObeying = true;
    await s.switchChain();
    expect(s.state()).toMatchObject({ chainId: 31337, error: null });
  });
  test("a rejected connect sets the error", async () => {
    const f = fakeProvider({
      ...happy(),
      eth_requestAccounts: () => {
        throw { code: 4001 };
      },
    });
    const s = createSession(cfg, fakeDiscovery([wallet(f.provider)]), memStore());
    await s.connect("io.test");
    expect(s.state().status).toBe("disconnected");
    expect(s.state().error).toBe("Cancelled in the wallet");
  });
  test("walletErrorText reads nested codes", () => {
    expect(walletErrorText({ cause: { code: 4100 } })).toBe(
      "The wallet does not allow this site to use that account. Check the account at the top of the page and try again, or connect the wallet anew.",
    );
    expect(walletErrorText({ data: { originalError: { code: -32002 } } })).toBe(
      "A request is already open in the wallet",
    );
    expect(walletErrorText(new Error("x"))).toBe("The wallet could not complete the request");
  });

  describe("a wallet that refuses the account (4100)", () => {
    const ME = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
    const sign = { method: "eth_signTypedData_v4", params: [ME, "{}"] };
    /** Refuses `method` until `opens` was asked; after that it names `accounts`. */
    const refusing = (opens: string | null, accounts: string[] = [ME.toLowerCase()]) => {
      const calls: string[] = [];
      let open = false;
      const request = async ({ method }: { method: string }) => {
        calls.push(method);
        if (method === opens) open = true;
        if (method === "eth_accounts") return accounts;
        if (method === "eth_requestAccounts" || method === "wallet_requestPermissions") return [];
        if (!open) throw { code: 4100 };
        return "0xsigned";
      };
      return { calls, wallet: askingAgain({ request }, ME) };
    };

    test("is asked for the permission, and the request goes out again", async () => {
      const { calls, wallet } = refusing("eth_requestAccounts");
      expect(await wallet.request(sign)).toBe("0xsigned");
      expect(calls).toEqual([sign.method, "eth_requestAccounts", "eth_accounts", sign.method]);
    });
    test("that takes itself for connected opens its list of accounts", async () => {
      const { calls, wallet } = refusing("wallet_requestPermissions");
      expect(await wallet.request(sign)).toBe("0xsigned");
      expect(calls.filter((x) => x === sign.method)).toHaveLength(3);
      expect(calls).toContain("wallet_requestPermissions");
    });
    test("gets nothing to sign for another account, and is asked twice at most", async () => {
      const other = refusing("eth_requestAccounts", ["0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"]);
      await expect(other.wallet.request(sign)).rejects.toMatchObject({ code: 4100 });
      expect(other.calls.filter((x) => x === sign.method)).toHaveLength(1);
      const never = refusing(null);
      await expect(never.wallet.request(sign)).rejects.toEqual({ code: 4100 });
      expect(never.calls.filter((x) => x === sign.method)).toHaveLength(3);
    });
    test("and has another account now: the page takes that one, and nothing is signed", async () => {
      const OTHER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
      let now = [ME];
      const f = fakeProvider({
        ...happy(),
        eth_requestAccounts: () => now,
        eth_accounts: () => now,
        eth_signTypedData_v4: () => {
          throw { code: 4100 };
        },
      });
      const s = createSession(cfg, fakeDiscovery([wallet(f.provider)]), memStore());
      await s.connect("io.test");
      expect(s.state().account).toBe(ME);
      now = [OTHER];
      const typed = {
        domain: { name: "x" },
        types: { A: [{ name: "a", type: "uint256" }] },
        primaryType: "A",
        message: { a: 1n },
      } as const;
      await expect(s.walletClient()?.signTypedData({ account: ME, ...typed })).rejects.toThrow();
      expect(s.state()).toMatchObject({ status: "connected", account: OTHER });
    });
    test("is not asked after a no of the person, or for a request that needs no account", async () => {
      const calls: string[] = [];
      const no = (code: number) =>
        askingAgain(
          {
            request: async ({ method }) => {
              calls.push(method);
              throw { code };
            },
          },
          ME,
        );
      await expect(no(4001).request(sign)).rejects.toEqual({ code: 4001 });
      await expect(no(4100).request({ method: "eth_chainId" })).rejects.toEqual({ code: 4100 });
      expect(calls).toEqual([sign.method, "eth_chainId"]);
    });
  });

  const deferred = () => {
    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  test("disconnect during a pending connect stays disconnected", async () => {
    const d = deferred();
    const f = fakeProvider({ ...happy(), eth_requestAccounts: () => d.promise });
    const store = memStore();
    const s = createSession(cfg, fakeDiscovery([wallet(f.provider)]), store);
    const p = s.connect("io.test");
    s.disconnect();
    d.resolve([LOWER]);
    await p;
    expect(s.state().status).toBe("disconnected");
    expect(store.m.has(STORAGE_KEY)).toBe(false);
    expect(f.listenerCount("chainChanged")).toBe(0);
  });
  test("connect while connecting is refused", async () => {
    const d = deferred();
    const f = fakeProvider({ ...happy(), eth_requestAccounts: () => d.promise });
    const g = fakeProvider(happy());
    const other: Discovered = {
      info: { uuid: "v", name: "Other", icon: null, rdns: "io.other" },
      provider: g.provider,
    };
    const s = createSession(cfg, fakeDiscovery([wallet(f.provider), other]), memStore());
    const a = s.connect("io.test");
    await s.connect("io.other");
    expect(g.calls).toHaveLength(0);
    d.resolve([LOWER]);
    await a;
    expect(s.state().walletName).toBe("Test");
  });
  test("reconnect overtaken by connect does not clobber it", async () => {
    const d = deferred();
    const f = fakeProvider({ ...happy(), eth_accounts: () => d.promise });
    const g = fakeProvider(happy());
    const other: Discovered = {
      info: { uuid: "v", name: "Other", icon: null, rdns: "io.other" },
      provider: g.provider,
    };
    const store = memStore();
    store.m.set(STORAGE_KEY, "io.test");
    const s = createSession(cfg, fakeDiscovery([wallet(f.provider), other]), store);
    const r = s.reconnect();
    await s.connect("io.other");
    d.resolve([LOWER]);
    await r;
    expect(s.state().walletName).toBe("Other");
    expect(store.m.get(STORAGE_KEY)).toBe("io.other");
    expect(f.listenerCount("chainChanged")).toBe(0);
  });
  test("disconnect removes listeners; a second wallet detaches the first", async () => {
    const f = fakeProvider(happy());
    const g = fakeProvider(happy());
    const other: Discovered = {
      info: { uuid: "v", name: "Other", icon: null, rdns: "io.other" },
      provider: g.provider,
    };
    const s = createSession(cfg, fakeDiscovery([wallet(f.provider), other]), memStore());
    await s.connect("io.test");
    expect(f.listenerCount("accountsChanged")).toBe(1);
    await s.connect("io.other");
    expect(f.listenerCount("accountsChanged")).toBe(0);
    expect(g.listenerCount("accountsChanged")).toBe(1);
    s.disconnect();
    expect(g.listenerCount("accountsChanged")).toBe(0);
  });
  test("stale provider events and malformed values are ignored", async () => {
    const f = fakeProvider(happy());
    const s = createSession(cfg, fakeDiscovery([wallet(f.provider)]), memStore());
    await s.connect("io.test");
    f.emit("chainChanged", "garbage");
    f.emit("accountsChanged", ["nope"]);
    expect(s.state().chainId).toBe(31337);
    expect(s.state().account).toBe(CHECKSUM as Address);
    // a provider that cannot remove listeners must not drive a later session
    const stuck = fakeProvider(happy());
    stuck.provider.removeListener = undefined;
    const g = fakeProvider(happy());
    const second: Discovered = {
      info: { uuid: "v", name: "Other", icon: null, rdns: "io.other" },
      provider: g.provider,
    };
    const s2 = createSession(cfg, fakeDiscovery([wallet(stuck.provider), second]), memStore());
    await s2.connect("io.test");
    await s2.connect("io.other");
    stuck.emit("accountsChanged", []);
    stuck.emit("chainChanged", "0x1");
    expect(s2.state().status).toBe("connected");
    expect(s2.state().chainId).toBe(31337);
  });
  test("a failed connect clears storage", async () => {
    const f = fakeProvider({
      ...happy(),
      eth_requestAccounts: () => {
        throw { code: 4001 };
      },
    });
    const store = memStore();
    store.m.set(STORAGE_KEY, "io.test");
    const s = createSession(cfg, fakeDiscovery([wallet(f.provider)]), store);
    await s.connect("io.test");
    expect(store.m.has(STORAGE_KEY)).toBe(false);
  });
});
