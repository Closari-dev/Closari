// Spec D24: list → get → quote → build → sign locally → relay → positions → claim, through the Streamable HTTP
// transport, on M5a's anvil stack. Skips until M5a's API is on this branch.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Address, Hex, PublicClient } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { loadMcpConfig } from "../../src/config.ts";
import { createHttpApp } from "../../src/http.ts";
import { type JsonTypedData, toViemTypedData } from "../../src/signing.ts";

const STACK = join(import.meta.dir, "..", "..", "..", "api", "test", "stack.ts");
const HAVE = existsSync(STACK) && !!process.env.TEST_DATABASE_URL;
if (!HAVE)
  console.warn(
    "mcp e2e skipped: it needs M5a's apps/api/test/stack.ts on this branch and TEST_DATABASE_URL (spec D24)",
  );
const owner = mnemonicToAccount("test test test test test test test test test test test junk", {
  addressIndex: 6,
});

type Stack = {
  c: PublicClient;
  app: { fetch(req: Request, env?: unknown): Response | Promise<Response> };
  markets: Address[];
  stop(): Promise<void>;
};
type Sc = { data: unknown };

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
    stack = await mod.startStack(18830);
    apiServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 18831,
      fetch: (r) => stack.app.fetch(r, { peer: "127.0.0.1" }),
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
    const markets = (await call("closari_list_markets", { state: "TRADING" })).data as {
      address: Address;
    }[];
    const m = markets[0] as { address: Address };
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
    // Spec D8: the gas limit carries at least a 20% margin over the node's estimate at the quote block.
    const est = await stack.c
      .estimateGas({
        account: owner.address,
        to: built.direct.to,
        data: built.direct.data,
        blockNumber: BigInt(built.quote.block),
      })
      .catch(() => null);
    if (est !== null) expect(BigInt(built.direct.gas) * 10n >= est * 12n).toBe(true);
    const signature = await owner.signTypedData(toViemTypedData(built.typedData) as never);
    const relayed = (
      await call("closari_relay_signed_trade", { intentId: built.intentId, signature })
    ).data as { txHash: Hex };
    expect((await stack.c.waitForTransactionReceipt({ hash: relayed.txHash })).status).toBe(
      "success",
    );
    let shares = 0n;
    for (let i = 0; i < 60 && shares === 0n; i++) {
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
});
