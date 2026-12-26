import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { ApiFailure, CLIENT_MESSAGES } from "../../src/api/client.ts";
import { MCP_MESSAGES, RULE_TEXT } from "../../src/copy.ts";
import { ToolInputError, toolError } from "../../src/errors.ts";
import { defineTool, READ, toolResult } from "../../src/tools/define.ts";
import { connect, env, META, structured, textOf } from "../support.ts";

const probe = defineTool({
  name: "closari_get_pool",
  input: z.object({ n: z.number().int().optional().describe("n") }),
  annotations: READ,
  async run({ api }, i) {
    if (i.n === 0) throw new ToolInputError("n", "must be more than zero");
    if (i.n === 1) throw new Error("postgres://user:secret@10.0.0.1/db");
    const r = await api.pool();
    return {
      summary: "Pool read.",
      data: r.data,
      meta: r.meta,
      display: { x: "1.00 USDC" },
      nextSteps: ["step"],
    };
  },
});
const GEO = {
  error: {
    code: "GEO_BLOCKED",
    message:
      "New positions cannot be opened from this jurisdiction through this API. Exits stay open.",
  },
};

describe("tool framework (spec §6, D7)", () => {
  test("client and copy messages agree", () => {
    for (const k of Object.keys(CLIENT_MESSAGES) as (keyof typeof CLIENT_MESSAGES)[])
      expect(MCP_MESSAGES[k]).toBe(CLIENT_MESSAGES[k]);
  });
  test("registration: description ends with the rule text; annotations kept", async () => {
    const s = await connect([], { tools: [probe] });
    const { tools } = await s.client.listTools();
    expect(tools[0]?.description?.endsWith(RULE_TEXT)).toBe(true);
    expect(tools[0]?.annotations?.readOnlyHint).toBe(true);
    await s.close();
  });
  test("a result: summary then JSON; data, meta, display with its note, nextSteps; a log line", async () => {
    const s = await connect([{ method: "GET", path: "/v1/pool", body: env({ freeCash: "5" }) }], {
      tools: [probe],
    });
    const r = await s.client.callTool({ name: "closari_get_pool", arguments: {} });
    expect(textOf(r).startsWith("Pool read.\n\n{")).toBe(true);
    const sc = structured<{
      data: unknown;
      meta: unknown;
      display: { note: string };
      nextSteps: string[];
    }>(r);
    expect(sc.data).toEqual({ freeCash: "5" });
    expect(sc.meta).toEqual(META);
    expect(sc.display.note).toContain("Display values only");
    expect(sc.nextSteps).toEqual(["step"]);
    expect(
      s.logs.some((l) => l.includes('"tool":"closari_get_pool"') && l.includes('"code":"OK"')),
    ).toBe(true);
    await s.close();
  });
  test("errors: schema (before any API call), input, unexpected and API", async () => {
    const s = await connect([{ method: "GET", path: "/v1/pool", status: 451, body: GEO }], {
      tools: [probe],
    });
    const bad = await s.client.callTool({ name: "closari_get_pool", arguments: { n: "x" } });
    expect(bad.isError).toBe(true);
    expect(s.calls.length).toBe(0);
    expect(
      textOf(await s.client.callTool({ name: "closari_get_pool", arguments: { n: 0 } })),
    ).toContain("BAD_INPUT");
    const boom = await s.client.callTool({ name: "closari_get_pool", arguments: { n: 1 } });
    expect(textOf(boom)).toBe("INTERNAL: Something went wrong in the MCP server.");
    expect(s.logs.join("\n")).not.toContain("secret");
    const geo = await s.client.callTool({ name: "closari_get_pool", arguments: {} });
    expect(geo.isError).toBe(true);
    expect(textOf(geo)).toContain("GEO_BLOCKED: New positions cannot be opened");
    expect(textOf(geo)).toContain("Reading, selling, claiming and LP withdrawals stay open.");
    await s.close();
  });
  test("toolError hints and retry; bigints become strings", () => {
    const r = toolError(
      new ApiFailure("RATE_LIMITED", "Too many requests. Wait and try again.", 429, undefined, 12),
    );
    const text = (r.content[0] as { text: string }).text;
    expect(text).toContain("Retry after 12 s.");
    expect(text).toContain("closari_create_api_key");
    expect(toolResult({ summary: "s", data: { big: 1n } }).structuredContent).toEqual({
      data: { big: "1" },
      mode: "api",
    });
  });
});
