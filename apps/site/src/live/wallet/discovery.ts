export type Eip1193 = {
  request(args: { method: string; params?: unknown[] | Record<string, unknown> }): Promise<unknown>;
  on?(event: string, fn: (...a: never[]) => void): void;
  removeListener?(event: string, fn: (...a: never[]) => void): void;
};
export type WalletInfo = { uuid: string; name: string; icon: string | null; rdns: string };
export type Discovered = { info: WalletInfo; provider: Eip1193 };
export type WalletDiscovery = {
  list(): Discovered[];
  subscribe(fn: () => void): () => void;
  refresh(): void;
  stop(): void;
};

export const LEGACY_RDNS = "injected.legacy";

type Win = EventTarget & { ethereum?: Eip1193 };

function parse(detail: unknown): Discovered | null {
  if (typeof detail !== "object" || detail === null) return null;
  const { info, provider } = detail as { info?: Record<string, unknown>; provider?: Eip1193 };
  if (!info || typeof info !== "object") return null;
  const { uuid, name, rdns, icon } = info;
  if (typeof uuid !== "string" || typeof name !== "string" || typeof rdns !== "string") return null;
  if (!provider || typeof provider.request !== "function") return null;
  return {
    info: {
      uuid,
      name,
      rdns,
      icon: typeof icon === "string" && icon.startsWith("data:image/") ? icon : null,
    },
    provider,
  };
}

export function createWalletDiscovery(win?: Win): WalletDiscovery {
  const w: Win = win ?? (globalThis as unknown as { window: Win }).window;
  const announced = new Map<string, Discovered>();
  const subs = new Set<() => void>();
  const notify = () => {
    for (const fn of [...subs]) fn();
  };
  const onAnnounce = (e: Event) => {
    const d = parse((e as CustomEvent).detail);
    if (!d) return;
    announced.set(d.info.uuid, d);
    notify();
  };
  w.addEventListener("eip6963:announceProvider", onAnnounce);
  const request = () => w.dispatchEvent(new Event("eip6963:requestProvider"));
  request();
  return {
    list() {
      if (announced.size > 0) return [...announced.values()];
      if (w.ethereum && typeof w.ethereum.request === "function") {
        return [
          {
            info: { uuid: "legacy", name: "Browser wallet", icon: null, rdns: LEGACY_RDNS },
            provider: w.ethereum,
          },
        ];
      }
      return [];
    },
    subscribe(fn) {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
    refresh: request,
    stop() {
      w.removeEventListener("eip6963:announceProvider", onAnnounce);
      subs.clear();
    },
  };
}
