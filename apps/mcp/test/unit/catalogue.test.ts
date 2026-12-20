import { describe, expect, test } from "bun:test";
import { RULE_TEXT, TOOL_NAMES } from "../../src/copy.ts";
import { connect } from "../support.ts";

const WRITERS = [
  "closari_build_trade",
  "closari_relay_signed_trade",
  "closari_build_claim",
  "closari_build_lp_claim",
  "closari_create_api_key",
];

describe("the tool catalogue (spec §4, §7)", () => {
  test("19 tools, in order, each with the rule text, a title, an object schema and annotations", async () => {
    const s = await connect([]);
    const { tools } = await s.client.listTools();
    expect(tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
    for (const t of tools) {
      expect(t.description?.endsWith(RULE_TEXT)).toBe(true);
      expect(t.title).toBeTruthy();
      expect(t.inputSchema.type).toBe("object");
      expect(t.annotations?.openWorldHint).toBe(true);
    }
    const ro = tools
      .filter((t) => t.annotations?.readOnlyHint)
      .map((t) => t.name)
      .sort();
    expect(ro).toEqual(TOOL_NAMES.filter((n) => !WRITERS.includes(n)).sort());
    expect(
      tools.find((t) => t.name === "closari_relay_signed_trade")?.annotations?.destructiveHint,
    ).toBe(true);
    await s.close();
  });
  test("the recovery tools sit after closari_build_claim", () => {
    const i = TOOL_NAMES.indexOf("closari_build_claim");
    expect(TOOL_NAMES.slice(i + 1, i + 3)).toEqual([
      "closari_get_intent_status",
      "closari_build_lp_claim",
    ]);
  });
  test("schemas require only the fields without defaults", async () => {
    const s = await connect([]);
    const { tools } = await s.client.listTools();
    const req = (n: string) =>
      [...(tools.find((t) => t.name === n)?.inputSchema.required ?? [])].sort();
    expect(req("closari_build_trade")).toEqual(["address", "outcome", "owner", "shares"]);
    expect(req("closari_relay_signed_trade")).toEqual(["intentId", "signature"]);
    expect(req("closari_quote")).toEqual(["address", "outcome", "shares"]);
    expect(req("closari_get_settlement")).toEqual(["date", "ticker"]);
    expect(req("closari_get_intent_status")).toEqual(["intentId"]);
    expect(req("closari_build_lp_claim")).toEqual(["receiver"]);
    await s.close();
  });
});
