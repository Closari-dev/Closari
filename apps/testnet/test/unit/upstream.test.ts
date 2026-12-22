import { afterAll, describe, expect, test } from "bun:test";
import { loadTestnetConfig } from "../../src/config.ts";
import { RpcError } from "../../src/errors.ts";
import { openTestnet } from "../../src/open.ts";
import { ANSWER_MAX_BYTES, newBudget, Upstream } from "../../src/upstream.ts";

const SECRET = "secret-path-part";
let reply: () => Response | Promise<Response> = () => new Response("{}");
const seen: unknown[] = [];
const node = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    seen.push(await req.json());
    return reply();
  },
});
afterAll(() => node.stop(true));
const url = `http://127.0.0.1:${node.port}/${SECRET}`;
const err = async (u: Upstream, b = newBudget()) => {
  try {
    await u.request("eth_call", [], b);
  } catch (e) {
    if (e instanceof RpcError) return e;
    throw e;
  }
  throw new Error("expected a failure");
};

describe("the node behind the gateway", () => {
  test("an answer over the size limit is refused, and a batch shares one limit", async () => {
    const u = new Upstream(url);
    reply = () => Response.json({ jsonrpc: "2.0", id: 1, result: `0x${"0".repeat(2_000_000)}` });
    const budget = newBudget();
    expect(await u.request("eth_call", [], budget)).toBeString();
    expect(budget.bytes).toBeLessThan(ANSWER_MAX_BYTES - 2_000_000);
    expect((await err(u, budget)).code).toBe(-32005);
  });

  test("no failure names the node", async () => {
    const texts: string[] = [];
    const slow = new Upstream(url, 50);
    reply = () => Bun.sleep(500).then(() => new Response("{}"));
    texts.push((await err(slow)).message);
    const u = new Upstream(url);
    reply = () => new Response(`<html>${url}</html>`, { status: 502 });
    texts.push((await err(u)).message);
    reply = () => Response.redirect(url);
    texts.push((await err(u)).message);
    reply = () =>
      Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: `no ${url} here` } });
    texts.push((await err(u)).message);
    texts.push((await err(new Upstream(`http://127.0.0.1:1/${SECRET}`))).message);
    for (const t of texts) {
      expect(t).not.toContain(SECRET);
      expect(t).not.toContain("127.0.0.1");
    }
  });

  test("the service refuses to start on any other chain", async () => {
    for (const id of ["0x1237", "0x1", "31337", null]) {
      reply = () => Response.json({ jsonrpc: "2.0", id: 1, result: id });
      const cfg = loadTestnetConfig({ RPC_URL: url, FACTORY_ADDRESS: `0x${"12".repeat(20)}` });
      seen.length = 0;
      const e = await openTestnet(cfg, { log: () => {} }).catch((x) => x as Error);
      expect((e as Error).message).toMatch(/not on chain 31337|does not answer/);
      expect((e as Error).message).not.toContain(SECRET);
      expect(seen).toHaveLength(1);
    }
  });
});

describe("configuration", () => {
  const base = { RPC_URL: url, FACTORY_ADDRESS: `0x${"12".repeat(20)}` };
  const KEY = `0x${"5a".repeat(32)}`;
  const problem = (env: Record<string, string>) => {
    try {
      loadTestnetConfig({ ...base, ...env });
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };

  test("the defaults: loopback, port 18650, no faucet", () => {
    const c = loadTestnetConfig(base);
    expect([c.host, c.port, c.faucetPrivateKey]).toEqual(["127.0.0.1", 18_650, undefined]);
    expect(c.trustedProxyCidrs).toEqual(["127.0.0.1/32", "::1/128"]);
  });

  test("it listens on loopback only", () => {
    for (const h of ["0.0.0.0", "::", "192.0.2.1", "localhost"])
      expect(problem({ TESTNET_HOST: h })).toContain("TESTNET_HOST");
  });

  test("the faucet's key must be a private one, and is never printed", () => {
    const site = { SITE_ORIGINS: "https://site.example" };
    expect(problem({ FAUCET_PRIVATE_KEY: KEY, ...site })).toBe("");
    expect(problem({ FAUCET_PRIVATE_KEY: KEY })).toContain("SITE_ORIGINS is required");
    // anvil's public account 0.
    const known = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    expect(problem({ FAUCET_PRIVATE_KEY: known, ...site })).toContain("public test keys");
    for (const bad of [KEY.slice(0, 40), `0x${"0".repeat(64)}`]) {
      const p = problem({ FAUCET_PRIVATE_KEY: bad, ...site });
      expect(p).toContain("FAUCET_PRIVATE_KEY must be");
      expect(p).not.toContain(bad);
    }
  });

  test("malformed origins and proxies are named", () => {
    for (const o of ["site.example", "https://site.example/", "https://site.example/x", "*"])
      expect(problem({ SITE_ORIGINS: o })).toContain("SITE_ORIGINS");
    expect(problem({ TRUSTED_PROXY_CIDRS: "10.0.0.0/33" })).toContain("TRUSTED_PROXY_CIDRS");
  });
});
