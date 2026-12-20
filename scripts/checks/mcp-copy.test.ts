import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import {
  collectStrings,
  DOCS,
  describeLiterals,
  docHits,
  mcpCopyHits,
  plainHits,
  proseOf,
  SKIP_END,
  SKIP_START,
  SOURCE_GLOBS,
  stringLiterals,
} from "./check-mcp-copy.ts";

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
    expect(mcpCopyHits("A risk-free trade")).toContain("risk-free");
    expect(mcpCopyHits("Lists markets with their implied chance.")).toEqual([]);
  });
  test("strings and describe literals are collected", () => {
    expect(collectStrings({ a: "x", b: ["y", { c: "z" }], n: 1 })).toEqual(["x", "y", "z"]);
    expect(
      describeLiterals(`z.string().describe("Market address").max(3).describe('two')`),
    ).toEqual(["Market address", "two"]);
  });
  test("a // in text hides nothing: every text also gets a plain scan", () => {
    expect(mcpCopyHits("See https://example.test/x for the first odds")).toEqual(
      expect.arrayContaining(["first", "odds"]),
    );
    expect(plainHits("a // the first bet")).toEqual(expect.arrayContaining(["first", "bet"]));
    expect(plainHits("Learn the settlement rule; earnest betters")).toEqual([]);
  });
});

describe("string literals in source (item 6a)", () => {
  test("plain strings, template text and nested expressions; comments and regexes are skipped", () => {
    const src = [
      `// a comment with the first bet`,
      `/* a block with odds */`,
      `const re = /^0x[0-9a-f"]{40}$/i;`,
      `const a = "Built a sell";`,
      `const b = 'single';`,
      // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source as test input
      "const c = `of ${n} shares ${x ? `in ${\"nested\"} text` : 'other'} now`;",
      `const d = x / 2 / y; const e = "after division";`,
      `const f = "escaped \\" quote";`,
    ].join("\n");
    expect(stringLiterals(src)).toEqual([
      "Built a sell",
      "single",
      "of ",
      " shares ",
      "in ",
      "nested",
      " text",
      "other",
      " now",
      "after division",
      'escaped \\" quote',
    ]);
  });
  test("a banned word planted in a tool's string fails; the real sources are clean", () => {
    const planted = `throw new ToolInputError("shares", \`the first \${x} shares\`);`;
    expect(stringLiterals(planted).flatMap(mcpCopyHits)).toContain("first");
    const root = join(import.meta.dir, "..", "..");
    const files = SOURCE_GLOBS.flatMap((g) => [...new Glob(g).scanSync(root)]);
    expect(files.some((f) => f.replaceAll("\\", "/").endsWith("apps/mcp/src/mode.ts"))).toBe(true);
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const lits = stringLiterals(readFileSync(join(root, f), "utf8"));
      expect(lits.length).toBeGreaterThan(0);
      expect(lits.flatMap(mcpCopyHits)).toEqual([]);
    }
  });
});

describe("docs as prose (item 6b)", () => {
  test("a plain scan by line; a // does not hide the words after it", () => {
    expect(docHits("intro\nsee http://x.test // the first odds\n")).toEqual([
      "odds (near line 2)",
      "first (near line 2)",
    ]);
  });
  test("a section between the markers is skipped", () => {
    const doc = `ok\n${SKIP_START}\nnever say bet or yield\n${SKIP_END}\nthe first one`;
    expect(proseOf(doc)).not.toContain("bet");
    expect(docHits(doc).map((h) => h.split(" ")[0])).toEqual(["first"]);
  });
  test("the funds document, the runbook and the README are scanned and clean", () => {
    const root = join(import.meta.dir, "..", "..");
    expect(DOCS).toEqual([
      "docs/keep-access-to-your-funds.md",
      "infra/runbook-mcp.md",
      "apps/mcp/README.md",
    ]);
    for (const d of DOCS) expect(docHits(readFileSync(join(root, d), "utf8"))).toEqual([]);
  });
});
