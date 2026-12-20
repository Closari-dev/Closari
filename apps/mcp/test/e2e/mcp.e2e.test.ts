// Spec D24: list → get → quote → build → sign locally → relay → positions → claim, through the Streamable HTTP
// transport, on M5a's anvil stack. Skips until M5a's API is on this branch.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { type Address, createWalletClient, type Hex, http, type PublicClient } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { loadMcpConfig } from "../../src/config.ts";
import { createHttpApp } from "../../src/http.ts";
import { type JsonTypedData, toViemTypedData } from "../../src/signing.ts";

const STACK = join(import.meta.dir, "..", "..", "..", "api", "test", "stack.ts");
const HAVE = existsSync(STACK) && !!process.env.TEST_DATABASE_URL;
const WHY_SKIPPED =
  "mcp e2e skipped: it needs M5a's apps/api/test/stack.ts on this branch and TEST_DATABASE_URL (spec D24)";
// CI runs this suite on purpose: there a skip would hide a broken setup, so it fails instead.
if (!HAVE && process.env.CI) throw new Error(`${WHY_SKIPPED}; CI is set, so this is a failure`);
if (!HAVE) console.warn(WHY_SKIPPED);
const owner = mnemonicToAccount("test test test test test test test test test test test junk", {
  addressIndex: 6,
});

/** The fields of M5a's `Stack` (apps/api/test/stack.ts) this test reads. The module is imported only at run time,
 *  through STACK, so this file typechecks on a branch without it. */
type Stack = {
  chain: { rpc: string; client: PublicClient };
  ix: { tick(): Promise<unknown> };
  app: { fetch(req: Request, env?: { peer?: string }): Response | Promise<Response> };
  markets: Address[];
  stop(): Promise<void>;
};
type Sc = { data: unknown };
type Mk = { address: Address; ticker: string; date: string };
const ENTRY = join(import.meta.dir, "..", "..", "src", "stdio.ts");
/** The minimum a child Bun needs; nothing else of this process's environment (as in unit/stdio.test.ts). */
const base = () => {
  const out: Record<string, string> = {};
  for (const k of [
    "PATH",
    "Path",
    "SYSTEMROOT",
    "SystemRoot",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
  ]) {
    const v = process.env[k];
    if (v) out[k] = v;
  }
  return out;
};

describe.skipIf(!HAVE)("MCP on the M5a stack (spec D24)", () => {
  let stack: Stack;
  let apiServer: ReturnType<typeof Bun.serve>;
  let mcpServer: ReturnType<typeof Bun.serve>;
  let app: ReturnType<typeof createHttpApp>;
  let client: Client;
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    if (r.isError) throw new Error(`${name}: ${JSON.stringify(r.content)}`);
    return r.structuredContent as Sc;
  };

  beforeAll(async () => {
    const mod = (await import(STACK)) as {
      startStack(port: number, env?: Record<string, string>): Promise<Stack>;
    };
    stack = await mod.startStack(18830, { GEOFENCE_MODE: "header" });
    apiServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 18831,
      // As the API's main.ts: the socket peer, which TRUSTED_PROXY_CIDRS (loopback by default) checks.
      fetch: (r, srv) => stack.app.fetch(r, { peer: srv.requestIP(r)?.address ?? "" }),
    });
    app = createHttpApp(loadMcpConfig({ CLOSARI_API_URL: "http://127.0.0.1:18831" }, "http"), {
      log: () => {},
    });
    mcpServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 18832,
      idleTimeout: 120,
      fetch: (r, s) => app.fetch(r, s),
    });
    client = new Client({ name: "e2e", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:18832/mcp")));
  }, 600_000);

  afterAll(async () => {
    await client?.close();
    await app?.close();
    mcpServer?.stop(true);
    apiServer?.stop(true);
    await stack?.stop();
  });

  test("list → get → quote → build → sign → relay → positions → claim", async () => {
    const markets = (await call("closari_list_markets", { state: "TRADING" })).data as Mk[];
    const m = markets[0] as Mk;
    expect(m).toBeDefined();
    await call("closari_get_market", { address: m.address });
    const q = (
      await call("closari_quote", {
        address: m.address,
        outcome: 1,
        shares: "10",
        account: owner.address,
      })
    ).data as { gross: string };
    expect(q.gross).toMatch(/^\d+$/);
    const built = (
      await call("closari_build_trade", {
        address: m.address,
        owner: owner.address,
        outcome: 1,
        shares: "10",
        mode: "eip3009",
      })
    ).data as {
      intentId: Hex;
      typedData: JsonTypedData;
      direct: { to: Address; data: Hex; gas: string };
      quote: { block: number };
    };
    // Spec D8: the gas limit carries at least a 20% margin over the node's estimate at the quote block. The
    // eip3009 build gives the owner no market allowance, so `direct` would revert there; build again with mode
    // direct, send its approve from the owner, then estimate `direct`. A null estimate fails the test.
    const direct = (
      await call("closari_build_trade", {
        address: m.address,
        owner: owner.address,
        outcome: 1,
        shares: "10",
        mode: "direct",
      })
    ).data as {
      approve: { to: Address; data: Hex } | null;
      direct: { to: Address; data: Hex; gas: string };
    };
    if (direct.approve) {
      const wallet = createWalletClient({ account: owner, transport: http(stack.chain.rpc) });
      const hash = await wallet.sendTransaction({
        chain: undefined,
        to: direct.approve.to,
        data: direct.approve.data,
      });
      expect((await stack.chain.client.waitForTransactionReceipt({ hash })).status).toBe("success");
    }
    const est = await stack.chain.client
      .estimateGas({ account: owner.address, to: direct.direct.to, data: direct.direct.data })
      .catch(() => null);
    expect(est).not.toBeNull();
    expect(BigInt(direct.direct.gas) * 10n >= (est as bigint) * 12n).toBe(true);
    const signature = await owner.signTypedData(toViemTypedData(built.typedData) as never);
    const relayed = (
      await call("closari_relay_signed_trade", { intentId: built.intentId, signature })
    ).data as { txHash: Hex };
    expect(
      (await stack.chain.client.waitForTransactionReceipt({ hash: relayed.txHash })).status,
    ).toBe("success");
    let shares = 0n;
    // Positions come from the indexer, which nothing runs in the stack: tick it before each read.
    for (let i = 0; i < 60 && shares === 0n; i++) {
      await stack.ix.tick();
      const p = (await call("closari_get_positions", { account: owner.address })).data as {
        positions: { market: string; outcome: number; shares: string }[];
      };
      shares = p.positions
        .filter((x) => x.market.toLowerCase() === m.address.toLowerCase() && x.outcome === 1)
        .reduce((s, x) => s + BigInt(x.shares), 0n);
      if (shares === 0n) await Bun.sleep(1_000);
    }
    expect(shares).toBe(10_000_000n);
    const claim = (await call("closari_build_claim", { account: owner.address })).data as {
      calls: unknown[];
    };
    expect(Array.isArray(claim.calls)).toBe(true);
    await call("closari_get_status");
    await call("closari_check_access");
    // Today's markets are not settled; the stack settles its first day (DAY − 8), so that day's settlement is a
    // real proof bundle.
    const settled = [
      ...((await call("closari_list_markets", { state: "RESOLVED" })).data as Mk[]),
      ...((await call("closari_list_markets", { state: "VOIDED" })).data as Mk[]),
    ][0];
    expect(settled).toBeDefined();
    const s = settled as Mk;
    const bundle = (await call("closari_get_settlement", { ticker: s.ticker, date: s.date }))
      .data as { ticker: string; date: string; markets: unknown[] };
    expect(bundle.ticker).toBe(s.ticker);
    expect(bundle.date).toBe(s.date);
    expect(bundle.markets.length).toBeGreaterThan(0);
  }, 600_000);

  test("GEO_BLOCKED reaches the agent through the HTTP transport", async () => {
    const blocked = new Client({ name: "e2e-geo", version: "0" });
    await blocked.connect(
      new StreamableHTTPClientTransport(new URL("http://127.0.0.1:18832/mcp"), {
        requestInit: { headers: { "x-closari-country": "US" } },
      }),
    );
    const list = await blocked.callTool({
      name: "closari_list_markets",
      arguments: { state: "TRADING" },
    });
    const m = ((list.structuredContent as Sc).data as { address: Address }[])[0];
    const r = await blocked.callTool({
      name: "closari_build_trade",
      arguments: { address: m?.address, owner: owner.address, outcome: 1, shares: "1" },
    });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain("GEO_BLOCKED");
    await blocked.close();
  }, 120_000);

  test("stdio smoke: the spawned entry reads the same API", async () => {
    const stdio = new Client({ name: "e2e-stdio", version: "0" });
    await stdio.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["run", ENTRY],
        env: { ...base(), CLOSARI_API_URL: "http://127.0.0.1:18831" },
        stderr: "pipe",
      }),
    );
    const list = await stdio.callTool({ name: "closari_list_markets", arguments: {} });
    expect(list.isError).toBeFalsy();
    const status = await stdio.callTool({ name: "closari_get_status", arguments: {} });
    expect(status.isError).toBeFalsy();
    await stdio.close();
  }, 60_000);
});
