// Overview §14, the whole list, over user-facing API copy: string literals in apps/api/src/copy/ and the text of every
// .describe(...), `description:`, `*Note:` and `issue:` string in apps/api/src (spec §8.7, D40). Identifiers are not scanned ("returns" is a Solidity keyword and a
// common word in code; user-facing copy has no such constraint).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

const WORDS = new Set([
  "bet",
  "bets",
  "betting",
  "wager",
  "wagers",
  "gamble",
  "gambling",
  "odds",
  "yield",
  "yields",
  "apy",
  "earn",
  "earns",
  "earning",
  "earnings",
  "returns",
  "guaranteed",
  "guarantee",
  "regulated",
  "licensed",
  "cftc",
  "partner",
  "partners",
  "partnership",
  "endorse",
  "endorsed",
  "endorses",
  "endorsement",
  "first",
]);
const PHRASES = [
  "risk free",
  "binary option",
  "passive income",
  "available in the us",
  "closing auction",
  "share of fees",
  "share of revenue",
  "revenue share",
  "returns your cost",
];

export function apiCopyHits(text: string): string[] {
  const flat = ` ${text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()} `;
  const found: string[] = [];
  for (const w of flat.trim().split(" ")) if (WORDS.has(w) && !found.includes(w)) found.push(w);
  for (const p of PHRASES) if (flat.includes(` ${p} `) && !found.includes(p)) found.push(p);
  return found;
}

const LITERAL = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
const DESCRIBE = /\.describe\(\s*("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)/g;
// Procedure descriptions and the note and issue strings that responses carry are user-facing too.
const PROP =
  /\b(?:description|[A-Za-z]*[Nn]ote|issue)\s*:\s*("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)/g;
const unquote = (s: string) => s.slice(1, -1);

export function copyStrings(source: string, file: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const out: string[] = [];
  const isCopy = file.replaceAll("\\", "/").includes("apps/api/src/copy/");
  if (isCopy) for (const m of code.match(LITERAL) ?? []) out.push(unquote(m));
  for (const m of code.matchAll(DESCRIBE))
    if (!isCopy || !out.includes(unquote(m[1] as string))) out.push(unquote(m[1] as string));
  for (const m of code.matchAll(PROP)) out.push(unquote(m[1] as string));
  return out;
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..", "..");
  const errors: string[] = [];
  for (const f of new Glob("apps/api/src/**/*.ts").scanSync(root)) {
    for (const s of copyStrings(readFileSync(join(root, f), "utf8"), f)) {
      const hits = apiCopyHits(s);
      if (hits.length) errors.push(`${f}: "${s.slice(0, 60)}": ${hits.join(", ")}`);
    }
  }
  if (errors.length) {
    console.error(`API copy (Overview §14):\n${errors.join("\n")}`);
    process.exit(1);
  }
  console.log("API copy passes Overview §14");
}
