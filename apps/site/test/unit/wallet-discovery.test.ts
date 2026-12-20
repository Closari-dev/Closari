import { describe, expect, test } from "bun:test";
import {
  createWalletDiscovery,
  type Eip1193,
  LEGACY_RDNS,
} from "../../src/live/wallet/discovery.ts";

const provider = (): Eip1193 => ({ request: async () => null });
const mkWin = () =>
  Object.assign(new EventTarget(), { ethereum: undefined as Eip1193 | undefined });
const announce = (win: EventTarget, info: Record<string, unknown>, p: unknown = provider()) =>
  win.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info, provider: p } }));
const info = (uuid: string, name = uuid, extra: Record<string, unknown> = {}) => ({
  uuid,
  name,
  rdns: `io.${uuid}`,
  icon: "data:image/svg+xml;base64,AAAA",
  ...extra,
});

describe("wallet discovery", () => {
  test("lists announced wallets, replacing by uuid", () => {
    const win = mkWin();
    const d = createWalletDiscovery(win);
    let n = 0;
    d.subscribe(() => n++);
    announce(win, info("a"));
    announce(win, info("b"));
    expect(d.list().map((w) => w.info.name)).toEqual(["a", "b"]);
    announce(win, info("a", "a2"));
    expect(d.list().map((w) => w.info.name)).toEqual(["a2", "b"]);
    expect(n).toBe(3);
    d.stop();
  });
  test("rejects malformed announcements and bad icons", () => {
    const win = mkWin();
    const d = createWalletDiscovery(win);
    announce(win, { uuid: "x", name: "x" });
    announce(win, info("y"), {});
    expect(d.list()).toHaveLength(0);
    announce(win, info("z", "z", { icon: "javascript:x" }));
    expect(d.list()[0]?.info.icon).toBeNull();
    expect(d.list()[0]?.info.rdns).toBe("io.z");
  });
  test("legacy entry only while nothing is announced", () => {
    const win = mkWin();
    win.ethereum = provider();
    const d = createWalletDiscovery(win);
    expect(d.list()).toHaveLength(1);
    expect(d.list()[0]?.info).toEqual({
      uuid: "legacy",
      name: "Browser wallet",
      icon: null,
      rdns: LEGACY_RDNS,
    });
    announce(win, info("a"));
    expect(d.list().map((w) => w.info.uuid)).toEqual(["a"]);
  });
  test("requests providers on create and refresh", () => {
    const win = mkWin();
    let n = 0;
    win.addEventListener("eip6963:requestProvider", () => n++);
    const d = createWalletDiscovery(win);
    expect(n).toBe(1);
    d.refresh();
    expect(n).toBe(2);
  });
  test("stop unsubscribes", () => {
    const win = mkWin();
    const d = createWalletDiscovery(win);
    d.stop();
    announce(win, info("a"));
    expect(d.list()).toHaveLength(0);
  });
});
