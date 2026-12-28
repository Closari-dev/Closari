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
import { CHECK_TEXT } from "../../src/copy.ts";
import { createHttpApp } from "../../src/http.ts";
import { type JsonTypedData, toViemTypedData } from "../../src/signing.ts";

const STACK = join(import.meta.dir, "..", "..", "..", "api", "test", "stack.ts");
const HAVE = existsSync(STACK) && !!process.env.TEST_DATABASE_URL;
const WHY_SKIPPED =
  "mcp e2e skipped: it needs M5a's apps/api/test/stack.ts on this branch and TEST_DATABASE_URL (spec D24)";
// CI runs this suite on purpose: there a skip would hide a broken setup, so it fails instead.
if (!HAVE && process.env.CI) throw new Error(`${WHY_SKIPPED}; CI is set, so this is a failure`);
if (!HAVE) console.warn(WHY_SKIPPED);
const MNEMONIC = "test test test test test test test test test test test junk";
const owner = mnemonicToAccount(MNEMONIC, { addressIndex: 6 });

/** The fields of M5a's `Stack` (apps/api/test/stack.ts) this test reads. The module is imported only at run time,
 *  through STACK, so this file typechecks on a branch without it. */
type Stack = {
  chain: { rpc: string; client: PublicClient };
  ix: { tick(): Promise<unknown> };
  app: { fetch(req: Request, env?: { peer?: string }): Response | Promise<Response> };
  markets: Address[];
  factory: Address;
  c: { pool: Address };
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
  let local: Record<string, string>;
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
    // The stack's chain is not Base: the server has to be told, and to have a connection to it.
    local = {
      CLOSARI_API_URL: "http://127.0.0.1:18831",
      CLOSARI_MODE: "api",
      CLOSARI_CHAIN_ID: "31337",
      CLOSARI_RPC_URL: stack.chain.rpc,
      CLOSARI_FACTORY: stack.factory,
    };
    app = createHttpApp(loadMcpConfig(local, "http"), { log: () => {} });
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

  /** Where the owner has shares after the first test. */
  let traded: Address;
  test("list → get → quote → build → sign → relay → positions → claim", async () => {
    const markets = (await call("closari_list_markets", { state: "TRADING" })).data as Mk[];
    const m = markets[0] as Mk;
    expect(m).toBeDefined();
    traded = m.address as Address;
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

  // The check of what the API built must never stand in the way of an honest answer: every kind, in several sizes, with and
  // without the caller's own terms. What is handed on is the API's own answer, to the last field.
  test("every honest answer of the real API passes the check unchanged", async () => {
    const m = traded;
    const api = async (body: unknown) => {
      const r = await fetch("http://127.0.0.1:18831/v1/trades/build", {
        method: "POST",
        // A visitor of its own, so that these questions do not use up the tools' limit.
        headers: { "content-type": "application/json", "x-real-ip": "203.0.113.77" },
        body: JSON.stringify(body),
      });
      return ((await r.json()) as { data: Record<string, unknown> }).data;
    };
    const now = Number((await stack.chain.client.getBlock()).timestamp);
    const terms: Record<string, unknown>[] = [
      {},
      { shares: "0.000001" },
      { shares: "0.333333", slippageBps: 0 },
      { shares: "7.654321", slippageBps: 500, deadline: now + 100_000_000 },
      { builder: "0x00000000000000000000000000000000000000b1", deadline: now + 3_600 },
    ];
    const kinds: Record<string, unknown>[] = [
      { mode: "auto" },
      { mode: "eip3009", maxTotal: "9" },
      { mode: "permit2" },
      { mode: "permit2", maxTotal: "9" },
      { mode: "direct" },
      { side: "sell", shares: "1" },
      { side: "sell", shares: "2.5", minNet: "0.01" },
    ];
    type Built = {
      data: Record<string, unknown> & {
        intent: Record<string, unknown>;
        mode: string;
        direct: { to: Address; data: Hex };
      };
      checked: unknown;
    };
    const comparable = ({ quote: _, direct, ...rest }: Built["data"]) => ({
      ...rest,
      direct: { to: direct.to, data: direct.data },
      fundsChecked: null,
      gasSource: null,
    });
    const refusals: unknown[] = [];
    let passed = 0;
    for (const kind of kinds)
      for (const t of terms) {
        const args = { address: m, owner: owner.address, outcome: 1, shares: "3", ...t, ...kind };
        const r = await client.callTool({ name: "closari_build_trade", arguments: args });
        // The API may refuse (a trade that is too small, say); the check may not.
        expect([args, JSON.stringify(r.content)]).toEqual([
          args,
          expect.not.stringContaining("ANSWER_REFUSED"),
        ]);
        if (r.isError) {
          const { code, details } = (r.structuredContent as { error: Record<string, unknown> })
            .error;
          refusals.push([code, (details as { error?: string } | undefined)?.error, args.shares]);
          continue;
        }
        passed += 1;
        const { data, checked } = r.structuredContent as Built;
        expect(checked).toEqual({ chainId: 31337, market: CHECK_TEXT.marketCompared });
        // The same order with the same salt, asked of the API itself.
        const { maxTotal, ...intent } = data.intent;
        const isSale = "side" in kind;
        const again = await api({
          ...intent,
          deadline: Number(intent.deadline),
          side: isSale ? "sell" : "buy",
          mode: data.mode,
          [isSale ? "minNet" : "maxTotal"]: maxTotal,
        });
        expect(comparable(data)).toEqual(comparable(again as Built["data"]));
      }
    // What the API itself refuses is a trade that the contract would not take.
    expect(refusals.filter((x) => (x as unknown[])[0] !== "SIMULATION_REVERTED")).toEqual([]);
    console.log(`  ${passed} honest answers passed; the API refused ${JSON.stringify(refusals)}`);
    expect(passed).toBeGreaterThan(28);

    const lp = { owner: owner.address, shares: "25" };
    for (const args of [
      { ...lp, kind: "instant" },
      { ...lp, kind: "instant", minAssets: "1.5", receiver: m },
      { ...lp, kind: "queued" },
    ]) {
      const r = await call("closari_build_lp_withdraw", args);
      expect((r.data as { call: { to: string } }).call.to).toBe(stack.c.pool);
    }
    for (const i of [6, 7, 9, 10, 11]) {
      const { address } = mnemonicToAccount(MNEMONIC, { addressIndex: i });
      await call("closari_build_claim", { account: address });
    }
  }, 300_000);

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
        env: { ...base(), ...local },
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
