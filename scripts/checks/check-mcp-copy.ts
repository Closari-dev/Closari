// Overview §14 on everything an agent or a user reads from the MCP server (spec D6): every string exported by
// apps/mcp/src/copy.ts, every .describe(...) literal in apps/mcp/src, every string literal and template-literal text in
// apps/mcp/src/tools/*.ts and apps/mcp/src/mode.ts, and the recovery docs. Stricter than the code-wide check:
// user-facing copy has no Solidity keyword to keep.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { bannedIn, PHRASES, WORDS } from "./check-banned-words.ts";

export const MCP_EXTRA_WORDS = [
  "returns",
  "regulated",
  "licensed",
  "cftc",
  "partner",
  "partners",
  "partnership",
  "endorse",
  "endorses",
  "endorsed",
  "endorsement",
  "first",
];
export const MCP_EXTRA_PHRASES = [
  "available in the us",
  "closing auction",
  "share of fees",
  "revenue share",
];

/** Source files whose string literals are user-facing text. */
export const SOURCE_GLOBS = ["apps/mcp/src/tools/*.ts", "apps/mcp/src/mode.ts"];
/** Docs scanned as prose. */
export const DOCS = [
  "docs/keep-access-to-your-funds.md",
  "infra/runbook-mcp.md",
  "apps/mcp/README.md",
];
/** A doc section that quotes the banned words themselves sits between these two markers and is not scanned. */
export const SKIP_START = "<!-- copy-check: off -->";
export const SKIP_END = "<!-- copy-check: on -->";

const words = (t: string) =>
  t
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

const ALL_WORDS = [...WORDS, ...MCP_EXTRA_WORDS];
const ALL_PHRASES = [...PHRASES.map((p) => p.replace("-", " ")), ...MCP_EXTRA_PHRASES];

/** A plain word-and-phrase scan: no comment stripping, so a "//" in prose hides nothing. */
export function plainHits(text: string): string[] {
  const ws = words(text);
  const hits = ALL_WORDS.filter((w) => ws.includes(w));
  const flat = ` ${ws.join(" ")} `;
  for (const p of ALL_PHRASES) if (flat.includes(` ${p} `)) hits.push(p);
  return hits;
}

/** Every §14 hit in one piece of user-facing text. */
export function mcpCopyHits(text: string): string[] {
  const hits = bannedIn(JSON.stringify(text));
  for (const h of [...bannedIn(text), ...plainHits(text)]) {
    const key = h === "risk free" ? "risk-free" : h;
    if (!hits.includes(key)) hits.push(key);
  }
  return hits;
}

export function collectStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) collectStrings(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) collectStrings(x, out);
  return out;
}

/** String literals passed to .describe(...). */
export function describeLiterals(source: string): string[] {
  return [...source.matchAll(/\.describe\(\s*(["'`])((?:\\.|(?!\1).)*)\1\s*\)/g)].map(
    (m) => m[2] as string,
  );
}

/** Characters after which a "/" starts a regular expression, not a division. */
const REGEX_AFTER = new Set([..."(,=:[!&|?{};+-*%<>~^", ""]);

/** Every string literal and the text parts of every template literal in TypeScript source. Comments and regular
 *  expressions are skipped; `${…}` expressions are scanned for their own literals. */
export function stringLiterals(src: string): string[] {
  const out: string[] = [];
  let i = 0;
  let last = ""; // the last non-space character outside a literal or comment
  // Template nesting: each entry counts the open braces of one `${…}` expression.
  const braces: number[] = [];
  const template = () => {
    // i is just after a backtick or a `}` closing an expression: read text to the next backtick or "${".
    let text = "";
    while (i < src.length) {
      const c = src[i] as string;
      if (c === "\\") {
        text += src.slice(i, i + 2);
        i += 2;
      } else if (c === "`") {
        i += 1;
        out.push(text);
        last = "`";
        return;
      } else if (c === "$" && src[i + 1] === "{") {
        i += 2;
        out.push(text);
        braces.push(0);
        last = "{";
        return;
      } else {
        text += c;
        i += 1;
      }
    }
    out.push(text);
  };
  while (i < src.length) {
    const c = src[i] as string;
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i += 1;
    } else if (c === "/" && n === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (c === "/" && REGEX_AFTER.has(last)) {
      i += 1;
      let inClass = false;
      while (i < src.length) {
        const r = src[i];
        if (r === "\\") i += 2;
        else {
          i += 1;
          if (r === "[") inClass = true;
          else if (r === "]") inClass = false;
          else if (r === "/" && !inClass) break;
          else if (r === "\n") break;
        }
      }
      while (i < src.length && /[a-z]/.test(src[i] as string)) i += 1;
      last = "/";
    } else if (c === '"' || c === "'") {
      let text = "";
      i += 1;
      while (i < src.length && src[i] !== c && src[i] !== "\n") {
        if (src[i] === "\\") {
          text += src.slice(i, i + 2);
          i += 2;
        } else {
          text += src[i];
          i += 1;
        }
      }
      i += 1;
      out.push(text);
      last = c;
    } else if (c === "`") {
      i += 1;
      template();
    } else if (braces.length && c === "{") {
      braces[braces.length - 1] = (braces[braces.length - 1] as number) + 1;
      i += 1;
      last = c;
    } else if (braces.length && c === "}") {
      i += 1;
      if (braces[braces.length - 1] === 0) {
        braces.pop();
        template();
      } else {
        braces[braces.length - 1] = (braces[braces.length - 1] as number) - 1;
        last = c;
      }
    } else {
      if (!/\s/.test(c)) last = /[A-Za-z0-9_$)\].]/.test(c) ? "a" : c;
      i += 1;
    }
  }
  return out.filter((t) => t.trim() !== "");
}

/** A doc's prose, without the sections between SKIP_START and SKIP_END. */
export function proseOf(doc: string): string {
  let out = "";
  let rest = doc;
  for (;;) {
    const s = rest.indexOf(SKIP_START);
    if (s < 0) return out + rest;
    out += rest.slice(0, s);
    const e = rest.indexOf(SKIP_END, s);
    if (e < 0) return out;
    rest = rest.slice(e + SKIP_END.length);
  }
}

/** Every hit in a doc, by line, as "line N: word". */
export function docHits(doc: string): string[] {
  return proseOf(doc)
    .split("\n")
    .flatMap((line, k) => plainHits(line).map((h) => `${h} (near line ${k + 1})`));
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..", "..");
  const copy = await import(join(root, "apps/mcp/src/copy.ts"));
  const texts = collectStrings(copy);
  for (const f of new Glob("apps/mcp/src/**/*.ts").scanSync(root))
    texts.push(...describeLiterals(readFileSync(join(root, f), "utf8")));
  for (const g of SOURCE_GLOBS)
    for (const f of new Glob(g).scanSync(root))
      texts.push(...stringLiterals(readFileSync(join(root, f), "utf8")));
  const errors = texts.flatMap((t) => mcpCopyHits(t).map((h) => `"${h}" in: ${t.slice(0, 80)}`));
  for (const d of DOCS)
    errors.push(...docHits(readFileSync(join(root, d), "utf8")).map((h) => `${d}: "${h}"`));
  if (errors.length) {
    console.error(`MCP copy (Overview §14):\n${errors.join("\n")}`);
    process.exit(1);
  }
  console.log(`MCP copy: ${texts.length} texts and ${DOCS.length} docs, no banned words`);
}
