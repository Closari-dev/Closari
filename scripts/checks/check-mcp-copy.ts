// Overview §14 on everything an agent reads from the MCP server (spec D6): every string exported by
// apps/mcp/src/copy.ts and every .describe(...) literal in apps/mcp/src. Stricter than the code-wide check:
// user-facing copy has no Solidity keyword to keep.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { bannedIn } from "./check-banned-words.ts";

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

const words = (t: string) =>
  t
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** Every §14 hit in one piece of user-facing text. */
export function mcpCopyHits(text: string): string[] {
  const hits = bannedIn(JSON.stringify(text));
  for (const h of bannedIn(text)) if (!hits.includes(h)) hits.push(h);
  const ws = words(text);
  for (const w of MCP_EXTRA_WORDS) if (ws.includes(w) && !hits.includes(w)) hits.push(w);
  const flat = ` ${ws.join(" ")} `;
  for (const p of MCP_EXTRA_PHRASES) if (flat.includes(` ${p} `) && !hits.includes(p)) hits.push(p);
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

if (import.meta.main) {
  const root = join(import.meta.dir, "..", "..");
  const copy = await import(join(root, "apps/mcp/src/copy.ts"));
  const texts = collectStrings(copy);
  for (const f of new Glob("apps/mcp/src/**/*.ts").scanSync(root))
    texts.push(...describeLiterals(readFileSync(join(root, f), "utf8")));
  const errors = texts.flatMap((t) => mcpCopyHits(t).map((h) => `"${h}" in: ${t.slice(0, 80)}`));
  if (errors.length) {
    console.error(`MCP copy (Overview §14):\n${errors.join("\n")}`);
    process.exit(1);
  }
  console.log(`MCP copy: ${texts.length} texts, no banned words`);
}
