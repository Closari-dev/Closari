import { describe, expect, test } from "bun:test";
import { collectStrings, describeLiterals, mcpCopyHits } from "./check-mcp-copy.ts";

describe("check-mcp-copy (spec D6)", () => {
  test("code-wide words, extra words and phrases are found", () => {
    expect(mcpCopyHits("Place a bet on the odds")).toEqual(expect.arrayContaining(["bet", "odds"]));
    expect(mcpCopyHits("This tool returns markets")).toContain("returns");
    expect(mcpCopyHits("The first market on the chain")).toContain("first");
    expect(mcpCopyHits("Settles at the closing auction")).toContain("closing auction");
    expect(mcpCopyHits("A share of fees for holders")).toContain("share of fees");
    expect(mcpCopyHits("Available in the US now")).toContain("available in the us");
    expect(mcpCopyHits("Pyth is a partner")).toContain("partner");
    expect(mcpCopyHits("Pool yield is high")).toContain("yield");
    expect(mcpCopyHits("Lists markets with their implied chance.")).toEqual([]);
  });
  test("strings and describe literals are collected", () => {
    expect(collectStrings({ a: "x", b: ["y", { c: "z" }], n: 1 })).toEqual(["x", "y", "z"]);
    expect(
      describeLiterals(`z.string().describe("Market address").max(3).describe('two')`),
    ).toEqual(["Market address", "two"]);
  });
});
