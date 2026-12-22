// Overview §14 copy rules and retired wording, over every UI string in apps/site/src: string literals, template text
// and JSX text.
// Comments and identifiers are not copy; check-banned-words.ts covers identifiers.
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { Glob } from "bun";
import ts from "typescript";

export const SITE_WORDS: ReadonlySet<string> = new Set([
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
  "guaranteed",
  "returns",
  "regulated",
  "licensed",
  "cftc",
  "partner",
  "partners",
  "partnered",
  "partnership",
]);
export const SITE_PHRASES: readonly string[] = [
  "risk-free",
  "risk free",
  "binary option",
  "passive income",
  "available in the us",
  "rate of return",
  "first prediction market",
];
/** Wording of the design that the Chainlink settlement replaced: signed price updates that somebody submits in a window,
 *  a market on the day's move, and eight markets per token. */
export const RETIRED_PHRASES: readonly string[] = [
  "submitted price",
  "submission window",
  "signed update",
  "move from the open",
  "ninety-six",
  "fallback submission",
];
export type Hit = { line: number; text: string; hit: string };

const KINDS: Record<string, ts.ScriptKind> = {
  ".jsx": ts.ScriptKind.JSX,
  ".tsx": ts.ScriptKind.TSX,
  ".ts": ts.ScriptKind.TS,
  ".js": ts.ScriptKind.JS,
};

function hitsIn(text: string): string[] {
  const lower = text.toLowerCase();
  const found: string[] = [];
  for (const w of lower.split(/[^a-z0-9]+/))
    if (SITE_WORDS.has(w) && !found.includes(w)) found.push(w);
  const flat = lower.replace(/\s+/g, " ");
  for (const p of [...SITE_PHRASES, ...RETIRED_PHRASES])
    if (flat.includes(p) && !found.includes(p)) found.push(p);
  return found;
}

function skipped(node: ts.Node): boolean {
  const p = node.parent;
  if (!p) return false;
  if ((ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) && p.moduleSpecifier === node)
    return true;
  if (ts.isImportTypeNode(p)) return true;
  if (
    ts.isCallExpression(p) &&
    p.expression.kind === ts.SyntaxKind.ImportKeyword &&
    p.arguments[0] === node
  )
    return true;
  if (ts.isJsxAttribute(p) && p.name.getText() === "className") return true;
  if (
    p.parent &&
    ts.isJsxAttribute(p.parent) &&
    ts.isJsxExpression(p) &&
    p.parent.name.getText() === "className"
  )
    return true;
  return false;
}

export function copyHits(fileName: string, source: string): Hit[] {
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    KINDS[extname(fileName)] ?? ts.ScriptKind.TS,
  );
  const out: Hit[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      node.kind === ts.SyntaxKind.JsxText
    ) {
      if (!skipped(node)) {
        const text = (node as ts.StringLiteral).text ?? node.getText(sf);
        for (const hit of hitsIn(text)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          out.push({ line, text, hit });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..", "..");
  let bad = 0;
  let scanned = 0;
  for (const f of new Glob("apps/site/src/**/*.{js,jsx,ts,tsx}").scanSync(root)) {
    scanned++;
    for (const h of copyHits(f, readFileSync(join(root, f), "utf8"))) {
      const t = h.text.replace(/\s+/g, " ").trim().slice(0, 60);
      console.error(`${f.replaceAll("\\", "/")}:${h.line}: "${h.hit}" in "${t}"`);
      bad++;
    }
  }
  if (scanned === 0) {
    console.error("site copy: no files scanned under apps/site/src");
    process.exit(1);
  }
  if (bad) {
    console.error(`site copy (Overview §14, retired wording): ${bad} hit(s)`);
    process.exit(1);
  }
  console.log("site copy clean");
}
