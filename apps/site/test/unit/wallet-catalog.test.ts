import { describe, expect, test } from "bun:test";
import { WALLET_CATALOG, walletList } from "../../src/live/wallet/catalog.ts";
import { type Discovered, LEGACY_RDNS } from "../../src/live/wallet/discovery.ts";

const found = (uuid: string, rdns: string, name = uuid): Discovered => ({
  info: { uuid, name, rdns, icon: null },
  provider: { request: async () => null },
});
const off = { walletConnectAvailable: false };

describe("wallet catalog", () => {
  test("order and ids are the B40 list", () => {
    expect(WALLET_CATALOG.map((e) => e.id)).toEqual([
      "robinhood",
      "metamask",
      "coinbase",
      "rabby",
      "trust",
      "safepal",
      "okx",
      "phantom",
    ]);
    expect(WALLET_CATALOG.map((e) => e.name)).toEqual([
      "Robinhood Wallet",
      "MetaMask",
      "Coinbase Wallet",
      "Rabby",
      "Trust Wallet",
      "SafePal",
      "OKX Wallet",
      "Phantom",
    ]);
  });

  test("every install URL is https", () => {
    for (const e of WALLET_CATALOG) expect(e.installUrl.startsWith("https://")).toBe(true);
  });

  test("deep links open the given page and are https", () => {
    const page = "https://example.test/terminal?m=1#x";
    for (const e of WALLET_CATALOG) {
      if (!e.mobileDeepLink) continue;
      const link = e.mobileDeepLink(page);
      expect(link.startsWith("https://")).toBe(true);
      expect(decodeURIComponent(link)).toContain("example.test/terminal");
    }
  });

  test("no detected wallets: all entries in catalog order", () => {
    const l = walletList([], off);
    expect(l.rows.map((r) => (r.kind === "catalog" ? r.entry.id : "x"))).toEqual(
      WALLET_CATALOG.map((e) => e.id),
    );
    expect(l.rows.every((r) => r.detected === null)).toBe(true);
    expect(l.others).toEqual([]);
    expect(l.walletConnect).toBe(false);
  });

  test("detected MetaMask and Rabby come first, in catalog order", () => {
    const l = walletList([found("r", "io.rabby"), found("m", "io.metamask")], off);
    const ids = l.rows.map((r) => (r.kind === "catalog" ? r.entry.id : "x"));
    expect(ids.slice(0, 2)).toEqual(["metamask", "rabby"]);
    expect(ids.slice(2)).toEqual(
      WALLET_CATALOG.map((e) => e.id).filter((i) => i !== "metamask" && i !== "rabby"),
    );
    expect(l.rows[0]?.detected?.info.uuid).toBe("m");
    expect(l.rows[2]?.detected).toBeNull();
  });

  test("rdns matching is case-insensitive", () => {
    const l = walletList([found("m", "IO.MetaMask")], off);
    expect(l.rows[0]?.kind === "catalog" && l.rows[0].entry.id).toBe("metamask");
    expect(l.others).toEqual([]);
  });

  test("matching is by namespace: equal or followed by a dot", () => {
    const id = (rdns: string) => {
      const r = walletList([found("x", rdns)], off).rows[0];
      return r?.kind === "catalog" && r.detected ? r.entry.id : null;
    };
    expect(id("com.coinbase.wallet")).toBe("coinbase");
    expect(id("io.metamask.flask")).toBe("metamask");
    expect(id("com.trustwallet.app")).toBe("trust");
    expect(id("app.phantom")).toBe("phantom");
    // OKX announces com.okex.wallet (okex.com, its former brand domain).
    expect(id("com.okex.wallet")).toBe("okx");
    expect(id("com.okx.wallet")).toBe("okx");
    expect(id("com.okexevil")).toBeNull();
    expect(id("io.metamaskevil")).toBeNull();
    expect(walletList([found("e", "io.metamaskevil")], off).others).toHaveLength(1);
  });

  test("an unknown rdns lands in others", () => {
    const l = walletList([found("z", "xyz.unknown", "Zed")], off);
    expect(l.others.map((r) => r.detected?.info.name)).toEqual(["Zed"]);
    expect(l.others[0]?.kind).toBe("other");
    expect(l.rows).toHaveLength(WALLET_CATALOG.length);
  });

  test("the legacy entry lands in others", () => {
    const l = walletList([found("legacy", LEGACY_RDNS, "Browser wallet")], off);
    expect(l.others).toHaveLength(1);
    expect(l.rows.every((r) => r.detected === null)).toBe(true);
  });

  test("a duplicate announcement does not create two rows", () => {
    const l = walletList([found("a", "io.metamask"), found("b", "io.metamask")], off);
    expect(l.rows.filter((r) => r.detected !== null)).toHaveLength(1);
    expect(l.rows[0]?.detected?.info.uuid).toBe("a");
    expect(l.others).toEqual([]);
  });

  test("walletConnectAvailable sets walletConnect", () => {
    expect(walletList([], { walletConnectAvailable: true }).walletConnect).toBe(true);
  });
});
