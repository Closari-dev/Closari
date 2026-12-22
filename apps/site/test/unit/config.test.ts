import { describe, expect, test } from "bun:test";
import { parseConfig } from "../../src/live/config.ts";

const good = {
  VITE_CLOSARI_API_URL: "http://127.0.0.1:18702/",
  VITE_CLOSARI_CHAIN_ID: "31337",
  VITE_CLOSARI_RPC_URL: "http://127.0.0.1:18701",
  VITE_CLOSARI_FACTORY: "0x5fbdb2315678afecb367f032d93f642f64180aa3",
};
describe("parseConfig", () => {
  test("complete env gives live mode with normalised values", () => {
    const c = parseConfig(good);
    expect(c.mode).toBe("live");
    if (c.mode !== "live") return;
    expect(c.apiUrl).toBe("http://127.0.0.1:18702");
    expect(c.chainId).toBe(31337);
    expect(c.factory).toBe("0x5FbDB2315678afecb367f032d93F642f64180aa3");
    expect(c.builder).toBe("0x0000000000000000000000000000000000000000");
    expect(c.explorerUrl).toBeNull();
  });
  test.each([
    "VITE_CLOSARI_API_URL",
    "VITE_CLOSARI_CHAIN_ID",
    "VITE_CLOSARI_RPC_URL",
    "VITE_CLOSARI_FACTORY",
  ])("missing %s gives paper mode naming it", (k) => {
    expect(parseConfig({ ...good, [k]: undefined })).toEqual({ mode: "paper", missing: [k] });
  });
  test("empty env gives paper mode with all four missing", () => {
    expect(parseConfig({})).toEqual({
      mode: "paper",
      missing: [
        "VITE_CLOSARI_API_URL",
        "VITE_CLOSARI_CHAIN_ID",
        "VITE_CLOSARI_RPC_URL",
        "VITE_CLOSARI_FACTORY",
      ],
    });
  });
  test("chain ids other than 4663 and 31337 are refused", () => {
    expect(parseConfig({ ...good, VITE_CLOSARI_CHAIN_ID: "1" })).toEqual({
      mode: "paper",
      missing: ["VITE_CLOSARI_CHAIN_ID"],
    });
  });
  test("non-http URLs and bad addresses are refused", () => {
    expect(parseConfig({ ...good, VITE_CLOSARI_API_URL: "javascript:alert(1)" }).mode).toBe(
      "paper",
    );
    expect(parseConfig({ ...good, VITE_CLOSARI_RPC_URL: "ftp://x" }).mode).toBe("paper");
    expect(parseConfig({ ...good, VITE_CLOSARI_FACTORY: "0x123" }).mode).toBe("paper");
    expect(
      parseConfig({ ...good, VITE_CLOSARI_FACTORY: "0x0000000000000000000000000000000000000000" })
        .mode,
    ).toBe("paper");
  });
  test("the faucet: on chain 31337 only, and only on the RPC's own origin", () => {
    const faucet = (env: Record<string, string>) => {
      const c = parseConfig({ ...good, ...env });
      return c.mode === "live" ? c.faucetUrl : "paper";
    };
    const url = "http://127.0.0.1:18701/faucet";
    expect(faucet({})).toBeNull();
    expect(faucet({ VITE_CLOSARI_FAUCET_URL: url })).toBe(url);
    expect(faucet({ VITE_CLOSARI_FAUCET_URL: url, VITE_CLOSARI_CHAIN_ID: "4663" })).toBeNull();
    for (const other of ["http://127.0.0.1:18709/faucet", "https://127.0.0.1:18701/faucet", "x"])
      expect(faucet({ VITE_CLOSARI_FAUCET_URL: other })).toBeNull();
  });
  test("optional builder and explorer", () => {
    const c = parseConfig({
      ...good,
      VITE_CLOSARI_BUILDER: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
      VITE_CLOSARI_EXPLORER_URL: "https://explorer.invalid/",
    });
    if (c.mode !== "live") throw new Error("expected live");
    expect(c.builder).toBe("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
    expect(c.explorerUrl).toBe("https://explorer.invalid");
  });
  test("a bad optional value is ignored, not fatal", () => {
    const c = parseConfig({
      ...good,
      VITE_CLOSARI_BUILDER: "nope",
      VITE_CLOSARI_EXPLORER_URL: "data:x",
    });
    expect(c.mode).toBe("live");
  });
  test("walletConnectProjectId: trimmed when set, null when blank or absent", () => {
    const get = (extra: Record<string, string>) => {
      const c = parseConfig({ ...good, ...extra });
      if (c.mode !== "live") throw new Error("expected live");
      return c.walletConnectProjectId;
    };
    expect(get({ VITE_WALLETCONNECT_PROJECT_ID: "  abc123 " })).toBe("abc123");
    expect(get({ VITE_WALLETCONNECT_PROJECT_ID: "   " })).toBeNull();
    expect(get({})).toBeNull();
  });
  test("URLs carrying a query or hash are refused", () => {
    expect(parseConfig({ ...good, VITE_CLOSARI_API_URL: "http://127.0.0.1:18702/?k=v" }).mode).toBe(
      "paper",
    );
    expect(parseConfig({ ...good, VITE_CLOSARI_RPC_URL: "http://127.0.0.1:18701/#x" }).mode).toBe(
      "paper",
    );
    const c = parseConfig({ ...good, VITE_CLOSARI_EXPLORER_URL: "https://explorer.invalid/?a=1" });
    if (c.mode !== "live") throw new Error("expected live");
    expect(c.explorerUrl).toBeNull();
  });
});
