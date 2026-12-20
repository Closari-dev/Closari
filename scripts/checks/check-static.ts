// D4: fails on any Slither or Wake finding at medium or above whose detector and Contract.function location are not
// triaged in security/triage.md, and on any disable comment in contracts/src without a matching triage pointer.
import { existsSync, readFileSync } from "node:fs";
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
};

const LOCATION = /^[A-Z]\w*\.(\w+|constructor)$/;
/** Slither detectors below medium that may be disabled without a triage pointer. */
export const POINTER_FREE = new Set(["low-level-calls"]);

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
    });
  }
  return rows;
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
const CONTAINER = /^\s*(?:abstract\s+)?(?:contract|library|interface)\s+\w+/;

/** The function, modifier or constructor whose body holds `line` (1-based), or null at contract level. */
export function enclosingFunction(source: string, line: number): string | null {
  const lines = source.split("\n");
  for (let i = Math.min(line, lines.length) - 1; i >= 0; i--) {
    const l = lines[i] ?? "";
    const m = DEF.exec(l);
    if (m) return m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? null;
    if (CONTAINER.test(l)) return null;
  }
  return null;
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
          r.tool === f.tool && r.detectors.includes(f.detector) && r.locations.includes(f.location),
      ),
  );
}

const DISABLE =
  /\/\/\s*(slither|wake)-disable-next-line\s+([\w-]+)(?:\s+--\s+triaged,\s+security\/triage\.md\s+(T\d+))?/;

export function disablePointerErrors(
  files: { path: string; text: string }[],
  rows: TriageRow[],
): string[] {
  const errors: string[] = [];
  for (const f of files) {
    f.text.split("\n").forEach((line, i) => {
      const m = DISABLE.exec(line);
      if (!m) return;
      const [, tool, detector = "", id] = m;
      const at = `${f.path}:${i + 1}`;
      if (!id) {
        if (!(tool === "slither" && POINTER_FREE.has(detector)))
          errors.push(`${at}: ${detector} is disabled without a triage pointer`);
        return;
      }
      const row = rows.find((r) => r.id === id);
      if (!row) errors.push(`${at}: ${id} is not a row in security/triage.md`);
      else if (!row.detectors.includes(detector))
        errors.push(`${at}: ${id} does not triage ${detector}`);
    });
  }
  return errors;
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..", "..");
  const contracts = join(root, "contracts");
  const slitherPath = process.argv[2] ?? join(contracts, "slither.json");
  const wakePath = process.argv[3] ?? join(contracts, ".wake", "detections.json");
  const errors: string[] = [];
  for (const [name, p, how] of [
    [
      "Slither",
      slitherPath,
      "slither . --config-file slither.config.json --json slither.json --fail-none",
    ],
    ["Wake", wakePath, "wake detect --export json all --min-impact medium"],
  ] as const)
    if (!existsSync(p)) errors.push(`${name} report missing at ${p}: run \`${how}\` in contracts/`);
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  const rows = parseTriage(readFileSync(join(root, "security", "triage.md"), "utf8"));
  const read = (rel: string) => {
    const p = join(contracts, rel);
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  };
  const findings = [
    ...slitherFindings(JSON.parse(readFileSync(slitherPath, "utf8"))),
    ...wakeFindings(JSON.parse(readFileSync(wakePath, "utf8")), read),
  ];
  const open = untriaged(findings, rows);
  const files = [...new Glob("src/**/*.sol").scanSync(contracts)]
    .filter((p) => !p.replaceAll("\\", "/").includes("src/vendor/"))
    .map((p) => ({
      path: p.replaceAll("\\", "/"),
      text: readFileSync(join(contracts, p), "utf8"),
    }));
  errors.push(...disablePointerErrors(files, rows));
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
