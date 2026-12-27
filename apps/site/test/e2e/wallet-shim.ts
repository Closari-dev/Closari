// An EIP-6963 "Test wallet" for the smoke. The page holds no key: every request goes through a function
// Playwright exposes, which answers account and chain requests itself and forwards the rest to anvil, whose
// unlocked dev account signs. With `signer` it is a wallet with a key of its own instead (kept here, never in the
// page): it signs, and sends signed transactions to `rpc`, which may then be the test network's gateway.
import type { Page } from "@playwright/test";
import { type Address, createWalletClient, type Hex, http, type PrivateKeyAccount } from "viem";
import { foundry } from "viem/chains";

export const TEST_WALLET = {
  name: "Test wallet",
  icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=",
  rdns: "dev.closari.testwallet",
} as const;

type RpcError = { code: number; message: string; data?: unknown };

export async function installWallet(
  page: Page,
  o: {
    rpc: string;
    account: Address;
    startChainId: number;
    signer?: PrivateKeyAccount;
    /** Filled with what the site asks the wallet to add. */
    added?: unknown[];
    /** Called for every request to sign or send; the wallet answers when it resolves. */
    onPrompt?: (method: string) => void | Promise<void>;
  },
): Promise<void> {
  const own = o.signer
    ? createWalletClient({ account: o.signer, chain: foundry, transport: http(o.rpc) })
    : null;
  let connected = false;
  let chainId = o.startChainId;
  let id = 0;

  await page.exposeFunction("__closariWalletRpc", async (method: string, params: unknown) => {
    switch (method) {
      case "eth_requestAccounts":
        connected = true;
        return [o.account];
      case "eth_accounts":
        return connected ? [o.account] : [];
      case "eth_chainId":
        return `0x${chainId.toString(16)}`;
      case "wallet_switchEthereumChain":
        chainId = 31337;
        return { result: null, emit: ["chainChanged", "0x7a69"] };
      case "wallet_addEthereumChain":
        o.added?.push(...(params as unknown[]));
        chainId = 31337;
        return { result: null, emit: ["chainChanged", "0x7a69"] };
    }
    const list = Array.isArray(params) ? [...params] : [];
    if (method === "eth_sendTransaction" || method.startsWith("eth_signTypedData"))
      await o.onPrompt?.(method);
    if (own && method === "eth_sendTransaction") {
      const tx = list[0] as { to: Address; data?: Hex; value?: Hex; gas?: Hex };
      try {
        return await own.sendTransaction({
          to: tx.to,
          data: tx.data,
          value: BigInt(tx.value ?? "0x0"),
          gas: tx.gas ? BigInt(tx.gas) : undefined,
        });
      } catch (e) {
        return { __rpcError: { code: -32000, message: e instanceof Error ? e.message : "failed" } };
      }
    }
    if (method === "eth_sendTransaction" && list[0] && typeof list[0] === "object") {
      list[0] = { ...(list[0] as Record<string, unknown>), from: o.account };
    }
    id += 1;
    const res = await fetch(o.rpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params: list }),
    });
    const body = (await res.json()) as { result?: unknown; error?: RpcError };
    // Rethrown as a plain { code, message } object; the page side turns it into an EIP-1193 error.
    if (body.error)
      return {
        __rpcError: { code: body.error.code, message: body.error.message, data: body.error.data },
      };
    return body.result ?? null;
  });

  await page.addInitScript((info) => {
    type Listener = (...args: unknown[]) => void;
    const w = window as unknown as {
      __closariWalletRpc(method: string, params: unknown): Promise<unknown>;
      __csp?: string[];
      __closariWalletFire?: typeof fire;
    };
    const listeners = new Map<string, Set<Listener>>();
    const fire = (event: string, ...args: unknown[]) => {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    };
    w.__closariWalletFire = fire;
    const provider = {
      request: async ({ method, params }: { method: string; params?: unknown }) => {
        const r = (await w.__closariWalletRpc(method, params ?? [])) as {
          emit?: [string, ...unknown[]];
          result?: unknown;
          __rpcError?: { code: number; message: string; data?: unknown };
        } | null;
        if (r && typeof r === "object" && "__rpcError" in r && r.__rpcError) {
          const err = new Error(r.__rpcError.message) as Error & { code: number; data?: unknown };
          err.code = r.__rpcError.code;
          err.data = r.__rpcError.data;
          throw err;
        }
        if (r && typeof r === "object" && !Array.isArray(r) && r.emit) {
          const [event, ...args] = r.emit;
          fire(event, ...args);
          return r.result;
        }
        return r;
      },
      on(event: string, fn: Listener) {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(fn);
        return provider;
      },
      removeListener(event: string, fn: Listener) {
        listeners.get(event)?.delete(fn);
        return provider;
      },
    };
    const detail = Object.freeze({
      info: Object.freeze({ uuid: crypto.randomUUID(), ...info }),
      provider,
    });
    const announce = () =>
      window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
    window.addEventListener("eip6963:requestProvider", announce);
    announce();
    document.addEventListener("securitypolicyviolation", (e) => {
      w.__csp ??= [];
      w.__csp.push(e.violatedDirective);
    });
  }, TEST_WALLET);
}

/** Another account is chosen in the wallet; `o` is what `installWallet` was given. */
export async function changeAccount(page: Page, o: { account: Address }, account: Address) {
  o.account = account;
  await page.evaluate((a) => {
    const w = window as unknown as { __closariWalletFire(e: string, ...x: unknown[]): void };
    w.__closariWalletFire("accountsChanged", [a]);
  }, account);
}

/** The CSP listener alone, for pages opened without the wallet. */
export async function installCspListener(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __csp?: string[] };
    document.addEventListener("securitypolicyviolation", (e) => {
      w.__csp ??= [];
      w.__csp.push(e.violatedDirective);
    });
  });
}
