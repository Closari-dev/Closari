import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { ApiFailure, CLIENT_MESSAGES } from "../../src/api/client.ts";
import { ChainReader } from "../../src/chain/reader.ts";
import type { McpConfig } from "../../src/config.ts";
import {
  ERROR_HINTS,
  MCP_MESSAGES,
  MODE_REASON_API_DOWN,
  MODE_REASON_API_DOWN_RECENT,
  RECOVERY_PREFIX,
  RECOVERY_TOOLS,
} from "../../src/copy.ts";
import { ApiBreaker, errorMode, withMode, withModeOutput } from "../../src/mode.ts";
import { defineTool, READ, toolResult } from "../../src/tools/define.ts";
import { ALL_TOOLS } from "../../src/tools/index.ts";
import { downError, FACTORY, FakeChain } from "../chain-fake.ts";
import { connect, env, structured, TEST_CFG, textOf } from "../support.ts";

const reader = () => new ChainReader(new FakeChain().withContracts(), FACTORY, 0n, () => {});
let clock = 1_800_000_000;
const deps = (mode: McpConfig["mode"], chain: ChainReader | null = reader()) => ({
  cfg: { ...TEST_CFG, mode },
  chain,
  breaker: new ApiBreaker(),
  now: () => clock,
});
const fail =
  (code: string, status = 0) =>
  () =>
    Promise.reject(new ApiFailure(code, "x", status));
const ok = (v: string) => async () => v;

async function failure(p: Promise<unknown>): Promise<ApiFailure> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiFailure) return e;
    throw e;
  }
  throw new Error("expected a failure");
}

describe("withMode (D32)", () => {
  test("api: the API only, never the chain, even when it is unreachable", async () => {
    let chainRuns = 0;
    const chain = async () => {
      chainRuns += 1;
      return "chain";
    };
    expect(await withMode(deps("api"), { api: ok("api"), chain })).toEqual({
      mode: "api",
      value: "api",
    });
    const f = await failure(withMode(deps("api"), { api: fail("API_UNREACHABLE"), chain }));
    expect(f.code).toBe("API_UNREACHABLE");
    expect(chainRuns).toBe(0);
  });

  test("recovery: the chain only; the API is never called", async () => {
    let apiRuns = 0;
    const api = async () => {
      apiRuns += 1;
      return "api";
    };
    expect(await withMode(deps("recovery"), { api, chain: ok("chain") })).toEqual({
      mode: "recovery",
      value: "chain",
    });
    expect(apiRuns).toBe(0);
  });

  test("recovery without a chain path is RECOVERY_UNSUPPORTED; without a reader CHAIN_NOT_CONFIGURED", async () => {
    const f = await failure(withMode(deps("recovery"), { api: ok("api") }));
    expect(f.code).toBe("RECOVERY_UNSUPPORTED");
    expect(f.message).toBe(MCP_MESSAGES.RECOVERY_UNSUPPORTED);
    const n = await failure(withMode(deps("recovery", null), { api: ok("a"), chain: ok("c") }));
    expect([n.code, n.message]).toEqual([
      "CHAIN_NOT_CONFIGURED",
      MCP_MESSAGES.CHAIN_NOT_CONFIGURED,
    ]);
  });

  for (const code of ["API_UNREACHABLE", "API_TIMEOUT"])
    test(`auto: ${code} falls back to the chain, with the reason`, async () => {
      expect(await withMode(deps("auto"), { api: fail(code), chain: ok("chain") })).toEqual({
        mode: "recovery",
        value: "chain",
        reason: MODE_REASON_API_DOWN,
      });
    });

  for (const code of ["API_BAD_RESPONSE", "GEO_BLOCKED", "RATE_LIMITED", "NOT_FOUND", "INTERNAL"])
    test(`auto: ${code} is not a fallback`, async () => {
      const f = await failure(withMode(deps("auto"), { api: fail(code), chain: ok("chain") }));
      expect(f.code).toBe(code);
    });

  test("auto: no fallback without a chain path or without a reader", async () => {
    expect((await failure(withMode(deps("auto"), { api: fail("API_UNREACHABLE") }))).code).toBe(
      "API_UNREACHABLE",
    );
    const f = await failure(
      withMode(deps("auto", null), { api: fail("API_TIMEOUT"), chain: ok("chain") }),
    );
    expect(f.code).toBe("API_TIMEOUT");
    expect(await withMode(deps("auto"), { api: ok("api"), chain: ok("chain") })).toEqual({
      mode: "api",
      value: "api",
    });
  });

  test("a tool with only a chain path runs on the chain in every mode, and needs the reader", async () => {
    for (const m of ["auto", "api", "recovery"] as const)
      expect(await withMode(deps(m), { chain: ok("chain") })).toEqual({
        mode: "recovery",
        value: "chain",
      });
    expect((await failure(withMode(deps("auto", null), { chain: ok("c") }))).code).toBe(
      "CHAIN_NOT_CONFIGURED",
    );
  });
});

describe("mode reporting (D35)", () => {
  test("toolResult writes mode: api by default, with no other change", () => {
    const r = toolResult({ summary: "Pool read.", data: { a: 1 } });
    expect(r.structuredContent).toEqual({ data: { a: 1 }, mode: "api" });
    expect((r.content[0] as { text: string }).text.startsWith("Pool read.\n\n{")).toBe(true);
  });

  test("recovery mode: mode and reason in structuredContent; the summary is prefixed", () => {
    const r = toolResult({
      summary: "1 open position.",
      data: {},
      mode: "recovery",
      modeReason: MODE_REASON_API_DOWN,
    });
    expect(r.structuredContent).toEqual({
      data: {},
      mode: "recovery",
      modeReason: MODE_REASON_API_DOWN,
    });
    const text = (r.content[0] as { text: string }).text;
    expect(text.startsWith(`${RECOVERY_PREFIX} ${MODE_REASON_API_DOWN}. 1 open position.`)).toBe(
      true,
    );
    const plain = toolResult({ summary: "Read.", data: {}, mode: "recovery" });
    expect((plain.content[0] as { text: string }).text.startsWith("[recovery mode] Read.")).toBe(
      true,
    );
  });

  test("withModeOutput carries the mode and reason into the tool output", async () => {
    const out = await withModeOutput(deps("auto"), {
      api: fail("API_UNREACHABLE"),
      chain: async () => ({ summary: "s", data: 1 }),
    });
    expect(out).toEqual({
      summary: "s",
      data: 1,
      mode: "recovery",
      modeReason: MODE_REASON_API_DOWN,
    });
  });
});

const probe = defineTool({
  name: "closari_get_pool",
  input: z.object({}),
  annotations: READ,
  run: (d) =>
    withModeOutput(d, {
      api: async () => ({ summary: "Pool read.", data: (await d.api.pool()).data }),
      chain: async () => ({
        summary: "Pool read from the chain.",
        data: (await d.chain?.head())?.number,
      }),
    }),
});

describe("modes through the MCP server", () => {
  test("every existing tool reports mode: api", async () => {
    const s = await connect([{ method: "GET", path: "/v1/pool", body: env({ freeCash: "5" }) }]);
    const r = await s.client.callTool({ name: "closari_get_pool", arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(structured(r).mode).toBe("api");
    await s.close();
  });

  test("recovery mode: an API-only tool is RECOVERY_UNSUPPORTED with the exit tools, and calls no API", async () => {
    const s = await connect([{ method: "GET", path: "/v1/pool", body: env({ freeCash: "5" }) }], {
      cfg: { mode: "recovery" },
      chain: reader(),
    });
    for (const name of ["closari_get_pool", "closari_list_markets", "closari_get_calendar"]) {
      const t = ALL_TOOLS.find((x) => x.name === name);
      expect(t).toBeDefined();
      const args = name === "closari_get_calendar" ? { from: "2026-12-21", to: "2026-12-22" } : {};
      const r = await s.client.callTool({ name, arguments: args });
      expect(r.isError).toBe(true);
      const e = structured<{ error: { code: string; message: string; hint: string } }>(r).error;
      expect(e.code).toBe("RECOVERY_UNSUPPORTED");
      expect(e.message).toBe(MCP_MESSAGES.RECOVERY_UNSUPPORTED);
      for (const tool of RECOVERY_TOOLS) expect(e.hint).toContain(tool);
    }
    expect(s.calls.length).toBe(0);
    await s.close();
  });

  test("auto mode: an unreachable API moves a two-path tool to the chain, said in the summary", async () => {
    const s = await connect([{ method: "GET", path: "/v1/pool", throws: "network" }], {
      tools: [probe],
      chain: reader(),
    });
    const r = await s.client.callTool({ name: "closari_get_pool", arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(
      textOf(r).startsWith(`[recovery mode] ${MODE_REASON_API_DOWN}. Pool read from the chain.`),
    ).toBe(true);
    expect(structured<Record<string, unknown>>(r)).toEqual({
      data: "1000",
      mode: "recovery",
      modeReason: MODE_REASON_API_DOWN,
    });
    await s.close();
  });

  test("auto mode with the API up: mode api", async () => {
    const s = await connect([{ method: "GET", path: "/v1/pool", body: env({ freeCash: "5" }) }], {
      tools: [probe],
      chain: reader(),
    });
    const r = await s.client.callTool({ name: "closari_get_pool", arguments: {} });
    expect(structured(r).mode).toBe("api");
    expect(textOf(r).startsWith("Pool read.")).toBe(true);
    await s.close();
  });
});

describe("recovery copy", () => {
  test("the four codes have their texts; the hint lists every exit tool", () => {
    expect(MCP_MESSAGES.CHAIN_UNAVAILABLE).toBe(
      "The chain could not be read through the configured RPC.",
    );
    expect(MCP_MESSAGES.RECOVERY_UNSUPPORTED).toBe(
      "This tool needs the Closari API. Recovery mode covers exits only.",
    );
    expect(MCP_MESSAGES.RECOVERY_EXITS_ONLY).toBe(
      "Recovery mode builds exits only: sells, claims, LP withdrawals and unstaking. New positions need the Closari API.",
    );
    expect(MCP_MESSAGES.CHAIN_NOT_CONFIGURED).toBe(
      "This needs CLOSARI_RPC_URL and CLOSARI_FACTORY.",
    );
    expect([...RECOVERY_TOOLS]).toEqual([
      "closari_get_positions",
      "closari_build_claim",
      "closari_build_lp_claim",
      "closari_build_lp_withdraw",
      "closari_build_unstake",
      "closari_build_trade (sells)",
      "closari_recovery_info",
    ]);
    for (const t of RECOVERY_TOOLS) expect(ERROR_HINTS.RECOVERY_UNSUPPORTED).toContain(t);
    for (const k of Object.keys(CLIENT_MESSAGES) as (keyof typeof CLIENT_MESSAGES)[])
      expect(MCP_MESSAGES[k]).toBe(CLIENT_MESSAGES[k]);
  });
});

describe("auto fallback on a gateway in front of a dead API (fix round 1, item 2)", () => {
  for (const status of [502, 503, 504])
    test(`API_BAD_RESPONSE with HTTP ${status} falls back`, async () => {
      expect(
        await withMode(deps("auto"), { api: fail("API_BAD_RESPONSE", status), chain: ok("chain") }),
      ).toEqual({ mode: "recovery", value: "chain", reason: MODE_REASON_API_DOWN });
    });
  for (const [code, status] of [
    ["API_BAD_RESPONSE", 500],
    ["API_BAD_RESPONSE", 200],
    ["UPSTREAM_RPC", 502],
    ["GEO_BLOCKED", 451],
    ["RATE_LIMITED", 503],
  ] as const)
    test(`${code} with HTTP ${status} does not fall back`, async () => {
      const f = await failure(
        withMode(deps("auto"), { api: fail(code, status), chain: ok("chain") }),
      );
      expect(f.code).toBe(code);
    });
});

describe("the auto-mode circuit breaker (fix round 1, item 7)", () => {
  test("after a fallback the API is skipped for 60 s, then tried again", async () => {
    const d = deps("auto");
    let apiCalls = 0;
    let apiUp = false;
    const api = async () => {
      apiCalls += 1;
      if (!apiUp) throw new ApiFailure("API_UNREACHABLE", "x", 0);
      return "api";
    };
    clock = 1_800_000_000;
    expect(await withMode(d, { api, chain: ok("chain") })).toEqual({
      mode: "recovery",
      value: "chain",
      reason: MODE_REASON_API_DOWN,
    });
    expect(apiCalls).toBe(1);
    apiUp = true;
    clock += 59;
    expect(await withMode(d, { api, chain: ok("chain") })).toEqual({
      mode: "recovery",
      value: "chain",
      reason: MODE_REASON_API_DOWN_RECENT,
    });
    expect(apiCalls).toBe(1);
    clock += 1;
    expect(await withMode(d, { api, chain: ok("chain") })).toEqual({ mode: "api", value: "api" });
    expect(apiCalls).toBe(2);
  });

  test("an API answer (GEO_BLOCKED), api mode, and a tool without a chain path never trip or use it", async () => {
    const d = deps("auto");
    clock = 1_800_000_000;
    await failure(withMode(d, { api: fail("GEO_BLOCKED", 451), chain: ok("chain") }));
    expect(d.breaker.isOpen(clock)).toBe(false);
    await withMode(d, { api: fail("API_TIMEOUT"), chain: ok("chain") });
    expect(d.breaker.isOpen(clock)).toBe(true);
    // A tool with no chain path still asks the API while the breaker is open.
    expect(await withMode(d, { api: ok("api") })).toEqual({ mode: "api", value: "api" });
    const a = { ...deps("api"), breaker: d.breaker };
    expect(await withMode(a, { api: ok("api"), chain: ok("chain") })).toEqual({
      mode: "api",
      value: "api",
    });
  });
});

describe("errors carry the mode (fix round 1, item 1)", () => {
  test("withMode tags its failures with the mode and the reason", async () => {
    const r = await failure(withMode(deps("recovery"), { api: ok("api") }));
    expect(errorMode(r)).toEqual({ mode: "recovery" });
    const a = await failure(withMode(deps("api"), { api: fail("GEO_BLOCKED", 451) }));
    expect(errorMode(a)).toEqual({ mode: "api" });
    const c = await failure(
      withMode(deps("auto"), {
        api: fail("API_UNREACHABLE"),
        chain: () => Promise.reject(new ApiFailure("CHAIN_UNAVAILABLE", "x", 0)),
      }),
    );
    expect(errorMode(c)).toEqual({ mode: "recovery", reason: MODE_REASON_API_DOWN });
  });

  test("recovery mode: RECOVERY_UNSUPPORTED carries mode recovery and the prefix", async () => {
    const s = await connect([], { cfg: { mode: "recovery" }, chain: reader() });
    const r = await s.client.callTool({ name: "closari_get_status", arguments: {} });
    expect(r.isError).toBe(true);
    const sc = structured<{ error: { code: string }; mode: string; modeReason?: string }>(r);
    expect([sc.error.code, sc.mode, sc.modeReason]).toEqual([
      "RECOVERY_UNSUPPORTED",
      "recovery",
      undefined,
    ]);
    expect(textOf(r).startsWith("[recovery mode] RECOVERY_UNSUPPORTED: ")).toBe(true);
    await s.close();
  });

  test("auto mode: a fallback whose chain read fails is mode recovery with the reason", async () => {
    const port = new FakeChain().withContracts();
    port.fail = downError;
    const s = await connect([{ method: "GET", path: "/v1/pool", throws: "network" }], {
      tools: [probe],
      chain: new ChainReader(port, FACTORY, 0n, () => {}),
    });
    const r = await s.client.callTool({ name: "closari_get_pool", arguments: {} });
    expect(r.isError).toBe(true);
    const sc = structured<{ error: { code: string }; mode: string; modeReason?: string }>(r);
    expect([sc.error.code, sc.mode, sc.modeReason]).toEqual([
      "CHAIN_UNAVAILABLE",
      "recovery",
      MODE_REASON_API_DOWN,
    ]);
    expect(
      textOf(r).startsWith(`[recovery mode] ${MODE_REASON_API_DOWN}. CHAIN_UNAVAILABLE: `),
    ).toBe(true);
    expect(textOf(r)).not.toContain("secret");
    await s.close();
  });

  test("api-mode errors carry mode api and no prefix; a gateway 502 falls back, a 451 does not", async () => {
    const geo = {
      error: { code: "GEO_BLOCKED", message: "New positions cannot be opened from here." },
    };
    const s = await connect([{ method: "GET", path: "/v1/pool", status: 451, body: geo }], {
      tools: [probe],
      chain: reader(),
    });
    const r = await s.client.callTool({ name: "closari_get_pool", arguments: {} });
    const sc = structured<{ error: { code: string }; mode: string }>(r);
    expect([sc.error.code, sc.mode]).toEqual(["GEO_BLOCKED", "api"]);
    expect(textOf(r).startsWith("GEO_BLOCKED: ")).toBe(true);
    await s.close();
    const g = await connect(
      [{ method: "GET", path: "/v1/pool", status: 502, body: "<html>Bad Gateway</html>" }],
      { tools: [probe], chain: reader() },
    );
    const f = await g.client.callTool({ name: "closari_get_pool", arguments: {} });
    expect(f.isError).toBeFalsy();
    expect(structured(f).mode).toBe("recovery");
    expect(textOf(f).startsWith(`[recovery mode] ${MODE_REASON_API_DOWN}.`)).toBe(true);
    await g.close();
  });
});
