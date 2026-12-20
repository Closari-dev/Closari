// D4: fails on any Slither or Wake finding at medium or above whose detector and Contract.function location are not
// triaged in security/triage.md, on a triage row that no longer matches a finding (and on an empty run of either
// tool), on a duplicate triage id, and on any slither-disable or wake-disable comment in contracts/src. Findings are
// never silenced inline: Slither drops a finding when any one of its elements sits under a disable comment, so an
// inline disable could hide a later, different finding that merely lists the same function.
// Run both analysers and this gate from scratch with `bun run static` (scripts/checks/run-static.ts).
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

export type Finding = {
  tool: "Slither" | "Wake";
  detector: string;
  impact: "high" | "medium";
  location: string;
  where: string;
};
export type TriageRow = {
  id: string | null;
  tool: string;
  detectors: string[];
  locations: string[];
  decision: string;
};

const LOCATION = /^[A-Z]\w*\.(\w+|constructor)$/;
/** Only a triage verdict clears a finding; a "Fixed" or "Retired" row does not. */
const VERDICT = /^(false positive|accepted)$/i;
export const isVerdict = (r: TriageRow): boolean => VERDICT.test(r.decision);

const ticks = (cell: string): string[] => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "");

export function parseTriage(md: string): TriageRow[] {
  const rows: TriageRow[] = [];
  for (const line of md.split("\n")) {
    if (!line.startsWith("|") || line.startsWith("|---")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (cells.length < 4 || cells[0] === "Tool") continue;
    const tool = (cells[0] ?? "").split(/\s+/)[0] ?? "";
    rows.push({
      id: /\((T\d+)\)/.exec(cells[1] ?? "")?.[1] ?? null,
      tool,
      detectors: ticks(cells[1] ?? ""),
      locations: ticks(cells[2] ?? "").filter((t) => LOCATION.test(t)),
      decision: cells[3] ?? "",
    });
  }
  return rows;
}

/** Duplicate T ids: a pointer must name exactly one row. */
export function triageErrors(rows: TriageRow[]): string[] {
  const seen = new Set<string>();
  const errors: string[] = [];
  for (const r of rows) {
    if (!r.id) continue;
    if (seen.has(r.id)) errors.push(`security/triage.md: ${r.id} is used by more than one row`);
    seen.add(r.id);
  }
  return errors;
}

type SlitherEl = { type?: string; name?: string; type_specific_fields?: { parent?: SlitherEl } };

function slitherLocation(el: SlitherEl | undefined): string {
  let e = el;
  while (e && e.type !== "function") e = e.type_specific_fields?.parent;
  if (e?.type === "function") {
    const contract = e.type_specific_fields?.parent?.name ?? "?";
    return `${contract}.${(e.name ?? "?").replace(/\(.*$/, "")}`;
  }
  let c = el;
  while (c && c.type !== "contract") c = c.type_specific_fields?.parent;
  return c?.name ?? el?.name ?? "?";
}

export function slitherFindings(report: unknown): Finding[] {
  const r = report as {
    success?: boolean;
    error?: string | null;
    results?: { detectors?: { check: string; impact: string; elements?: SlitherEl[] }[] };
  };
  if (r.success !== true) throw new Error(`Slither did not finish: ${r.error ?? "no report"}`);
  const out: Finding[] = [];
  for (const d of r.results?.detectors ?? []) {
    const impact = d.impact.toLowerCase();
    if (impact !== "high" && impact !== "medium") continue;
    const location = slitherLocation(d.elements?.[0]);
    out.push({ tool: "Slither", detector: d.check, impact, location, where: location });
  }
  return out;
}

const DEF = /^\s*(?:function\s+(\w+)|(constructor)\b|modifier\s+(\w+)|(fallback)\b|(receive)\b)/;
const CONTAINER = /^\s*(?:abstract\s+)?(?:contract|library|interface)\s+(\w+)/;

/** Code with comments and string literals blanked, so braces in them are not counted. */
function codeLines(source: string): string[] {
  let inBlock = false;
  return source.split("\n").map((line) => {
    let out = "";
    for (let i = 0; i < line.length; i++) {
      const two = line.slice(i, i + 2);
      if (inBlock) {
        if (two === "*/") {
          inBlock = false;
          i++;
        }
        continue;
      }
      if (two === "//") break;
      if (two === "/*") {
        inBlock = true;
        i++;
        continue;
      }
      const c = line[i] ?? "";
      if (c === '"' || c === "'") {
        const close = line.indexOf(c, i + 1);
        i = close === -1 ? line.length : close;
        continue;
      }
      out += c;
    }
    return out;
  });
}

/**
 * The function, modifier or constructor whose header or body holds `line` (1-based), or null at contract level.
 * Braces are counted from the enclosing contract's line, so a declaration after a function's body is not in it.
 */
export function enclosingFunction(source: string, line: number): string | null {
  const lines = source.split("\n");
  const code = codeLines(source);
  const last = Math.min(line, lines.length) - 1;
  let start = -1;
  for (let i = last; i >= 0; i--)
    if (CONTAINER.test(lines[i] ?? "")) {
      start = i;
      break;
    }
  if (start < 0) return null;
  let depth = 0;
  let fn: string | null = null;
  let fnDepth = 0;
  let open = false; // between a header and its body's `{`
  for (let i = start; i <= last; i++) {
    const c = code[i] ?? "";
    const m = i > start ? DEF.exec(c) : null;
    if (m && fn === null) {
      fn = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? null;
      fnDepth = depth;
      open = true;
    }
    for (const ch of c) {
      if (ch === "{") {
        depth++;
        open = false;
      } else if (ch === "}") {
        depth--;
        if (fn !== null && !open && depth === fnDepth && i < last) fn = null;
      } else if (ch === ";" && open && fn !== null && i < last) {
        fn = null; // a declaration without a body
        open = false;
      }
    }
  }
  return fn;
}

type WakeItem = {
  detector_name: string;
  impact: string;
  detection: {
    location: { relative_path: string | null; contract: string | null; start_line: number };
  };
};

export function wakeFindings(
  report: unknown,
  source: (relPath: string) => string | null,
): Finding[] {
  const out: Finding[] = [];
  for (const d of report as WakeItem[]) {
    const impact = d.impact.toLowerCase();
    if (impact !== "high" && impact !== "medium") continue;
    const loc = d.detection.location;
    // Wake writes the platform's separator; one form keeps `where` the same on Windows and Linux.
    const rel = loc.relative_path?.replaceAll("\\", "/") ?? null;
    const where = `${rel ?? "?"}:${loc.start_line}`;
    const text = rel ? source(rel) : null;
    const fn = text ? enclosingFunction(text, loc.start_line) : null;
    const location = loc.contract ? (fn ? `${loc.contract}.${fn}` : loc.contract) : where;
    out.push({ tool: "Wake", detector: d.detector_name, impact, location, where });
  }
  return out;
}

export function untriaged(findings: Finding[], rows: TriageRow[]): Finding[] {
  return findings.filter(
    (f) =>
      !rows.some(
        (r) =>
          isVerdict(r) &&
          r.tool === f.tool &&
          r.detectors.includes(f.detector) &&
          r.locations.includes(f.location),
      ),
  );
}

/**
 * Rows that no longer match a finding, and an empty run. Nothing is silenced inline (see the header), and Wake's export
 * keeps suppressed detections, so every location of every verdict row of either tool should match a finding; a row
 * that does not is stale, and a run that reports nothing most likely analysed nothing.
 */
export function staleRows(findings: Finding[], rows: TriageRow[]): string[] {
  const errors: string[] = [];
  for (const tool of ["Slither", "Wake"] as const) {
    const own = findings.filter((f) => f.tool === tool);
    if (own.length === 0)
      errors.push(
        `${tool} reported no finding at medium or above: a run that analysed nothing looks the same, so this fails`,
      );
    for (const r of rows) {
      if (r.tool !== tool || !isVerdict(r)) continue;
      const id = r.id ?? `${tool} row (${r.detectors.join(", ")})`;
      if (r.locations.length === 0) errors.push(`${id}: names no Contract.function location`);
      for (const loc of r.locations)
        if (!own.some((f) => r.detectors.includes(f.detector) && f.location === loc))
          errors.push(`${id}: stale, no ${tool} ${r.detectors.join("/")} finding at ${loc}`);
    }
  }
  return errors;
}

/** Any slither-disable or wake-disable/-enable marker, in any form: triage lives only in security/triage.md. */
const MARKER = /(slither|wake)-(disable|enable)/;

export function disableCommentErrors(files: { path: string; text: string }[]): string[] {
  const errors: string[] = [];
  for (const f of files)
    f.text.split("\n").forEach((line, i) => {
      if (MARKER.test(line))
        errors.push(
          `${f.path}:${i + 1}: disable comments are not allowed; triage the finding in security/triage.md`,
        );
    });
  return errors;
}

/** Slither's triage database silences findings outside security/triage.md. */
export function slitherDbError(contractsDir: string): string | null {
  const db = join(contractsDir, "slither.db.json");
  return existsSync(db)
    ? `contracts/slither.db.json exists: Slither's triage database hides findings from this gate; delete it`
    : null;
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..", "..");
  const contracts = join(root, "contracts");
  const slitherPath = process.argv[2] ?? join(contracts, "slither.json");
  const wakePath = process.argv[3] ?? join(contracts, ".wake", "detections.json");
  const errors: string[] = [];
  for (const [name, p] of [
    ["Slither", slitherPath],
    ["Wake", wakePath],
  ] as const)
    if (!existsSync(p)) errors.push(`${name} report missing at ${p}: run \`bun run static\``);
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  // Vendored sources too: a disable comment there could silence a finding whose other elements are ours.
  const files = [...new Glob("src/**/*.sol").scanSync(contracts)].map((p) => ({
    path: p.replaceAll("\\", "/"),
    text: readFileSync(join(contracts, p), "utf8"),
  }));
  // A report older than a source or analyser config describes other code.
  const inputs = [
    ...files.map((f) => join(contracts, f.path)),
    join(contracts, "slither.config.json"),
    join(contracts, "wake.toml"),
  ];
  const newest = Math.max(...inputs.map((p) => statSync(p).mtimeMs));
  for (const p of [slitherPath, wakePath])
    if (statSync(p).mtimeMs < newest)
      errors.push(
        `${p} is older than the contracts or the analyser config: run \`bun run static\``,
      );
  const dbError = slitherDbError(contracts);
  if (dbError) errors.push(dbError);
  const rows = parseTriage(readFileSync(join(root, "security", "triage.md"), "utf8"));
  errors.push(...triageErrors(rows));
  const read = (rel: string) => {
    const p = join(contracts, rel);
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  };
  const findings = [
    ...slitherFindings(JSON.parse(readFileSync(slitherPath, "utf8"))),
    ...wakeFindings(JSON.parse(readFileSync(wakePath, "utf8")), read),
  ];
  const open = untriaged(findings, rows);
  errors.push(...staleRows(findings, rows));
  errors.push(...disableCommentErrors(files));
  for (const f of findings)
    console.log(
      `${open.includes(f) ? "OPEN   " : "triaged"} ${f.tool} ${f.impact} ${f.detector} ${f.location} (${f.where})`,
    );
  if (open.length || errors.length) {
    for (const f of open)
      console.error(`untriaged ${f.tool} ${f.impact}: ${f.detector} at ${f.location} (${f.where})`);
    for (const e of errors) console.error(e);
    process.exit(1);
  }
  console.log(`static analysis: ${findings.length} findings at medium or above, all triaged`);
}
