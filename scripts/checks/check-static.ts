// D4: fails on any Slither or Wake finding at medium or above whose detector and Contract.function location are not
// triaged in security/triage.md, on a Wake triage row that no longer matches a finding (and on an empty Wake run), on a
// duplicate triage id, and on any disable comment in contracts/src whose detectors lack a matching triage pointer.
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
/** Slither detectors below medium that may be disabled without a triage pointer. */
export const POINTER_FREE = new Set(["low-level-calls"]);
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

/** `Contract.function` for `line` (1-based), or null outside a function. */
export function enclosingLocation(source: string, line: number): string | null {
  const fn = enclosingFunction(source, line);
  if (!fn) return null;
  const lines = source.split("\n");
  for (let i = Math.min(line, lines.length) - 1; i >= 0; i--) {
    const m = CONTAINER.exec(lines[i] ?? "");
    if (m) return `${m[1]}.${fn}`;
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
          isVerdict(r) &&
          r.tool === f.tool &&
          r.detectors.includes(f.detector) &&
          r.locations.includes(f.location),
      ),
  );
}

/**
 * Wake rows that no longer match a finding, and an empty Wake run. Wake's JSON export keeps suppressed detections, so
 * every Wake row should match one; a row that does not is stale, and a run that reports nothing compiled nothing.
 * Slither rows are not checked here: Slither drops what a disable comment silences, so those are bound by pointer.
 */
export function staleRows(findings: Finding[], rows: TriageRow[]): string[] {
  const wake = findings.filter((f) => f.tool === "Wake");
  const errors: string[] = [];
  if (wake.length === 0)
    errors.push(
      "Wake reported no finding at medium or above: a run that compiled nothing looks the same, so this fails",
    );
  for (const r of rows) {
    if (r.tool !== "Wake" || !isVerdict(r)) continue;
    const id = r.id ?? `Wake row (${r.detectors.join(", ")})`;
    if (r.locations.length === 0) errors.push(`${id}: names no Contract.function location`);
    for (const loc of r.locations)
      if (!wake.some((f) => r.detectors.includes(f.detector) && f.location === loc))
        errors.push(`${id}: stale, no Wake ${r.detectors.join("/")} finding at ${loc}`);
  }
  return errors;
}

// Every form Slither 0.11.6 or Wake 5.0.0 honours, in a `//` or `/*` comment. Slither reads -next-line, -start and
// -end with a list matching [a-zA-Z0-9_,-]* split on commas, empty items dropped, `all` = every detector
// (slither_core.parse_ignore_comments). Wake reads -next-line, -line, and a bare wake-disable ... wake-enable range,
// with a comma list where no list means every detector (regex_parser/solidity_parser.py). slither-disable-line is not
// a Slither form today but is read here so it cannot slip through later. Anything else that names a marker fails.
const MARKER = /(slither|wake)-(disable|enable)/;
const TOKEN =
  /(?:\/\/|\/\*)\s*(slither|wake)-(disable-next-line|disable-line|disable-start|disable-end|disable|enable)(?![\w-])/;
const SLITHER_LIST = /^\s*([a-zA-Z0-9_,-]*)/;
const WAKE_LIST = /^\s*([a-zA-Z0-9_-]*(?:\s*,\s*[a-zA-Z0-9_-]+)*)/;
const TAIL =
  /^\s*(?:--\s*triaged,\s*security\/triage\.md\s+(T\d+(?:\s*,\s*T\d+)*))?\s*(?:\*\/\s*)?$/;
const DETECTOR = /^[a-z][a-z0-9-]*$/;

type Marker = {
  i: number;
  tool: "slither" | "wake";
  form: string;
  items: string[];
  ids: string[];
  errors: string[];
};

/** Parses one line's disable comment exactly as the tool reads its list; null when the line names no marker. */
export function parseDisable(line: string, i: number): Marker | null {
  if (!MARKER.test(line)) return null;
  const m = TOKEN.exec(line);
  if (!m)
    return {
      i,
      tool: "slither",
      form: "",
      items: [],
      ids: [],
      errors: ["unrecognised disable comment"],
    };
  const tool = m[1] === "wake" ? "wake" : "slither";
  const form = m[2] ?? "";
  const rest = line.slice(m.index + m[0].length);
  const list = (tool === "slither" ? SLITHER_LIST : WAKE_LIST).exec(rest);
  const raw = list?.[1] ?? "";
  const parts = raw.split(",").map((d) => d.trim());
  const items = parts.filter(Boolean);
  const errors: string[] = [];
  if (items.length !== 0 && parts.length !== items.length)
    errors.push("the detector list has an empty item");
  for (const d of items) if (!DETECTOR.test(d)) errors.push(`"${d}" is not a detector name`);
  const tail = TAIL.exec(rest.slice(list?.[0].length ?? 0));
  if (!tail) errors.push("unexpected text after the detector list");
  const ids = (tail?.[1] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return { i, tool, form, items, ids, errors };
}

const isCode = (line: string): boolean => {
  const t = line.trim();
  return !(
    t === "" ||
    t.startsWith("//") ||
    t.startsWith("/*") ||
    t.startsWith("*") ||
    /^[{}]+;?$/.test(t)
  );
};

export function disablePointerErrors(
  files: { path: string; text: string }[],
  rows: TriageRow[],
): string[] {
  const errors: string[] = [];
  for (const f of files) {
    const lines = f.text.split("\n");
    const markers = lines.map((l, i) => parseDisable(l, i)).filter((m) => m !== null);
    for (const mk of markers) {
      const at = `${f.path}:${mk.i + 1}`;
      const name = `${mk.tool}-${mk.form}`;
      for (const e of mk.errors) errors.push(`${at}: ${e}`);
      if (!mk.form || mk.form === "disable-end" || mk.form === "enable") continue; // ends silence nothing
      const detectors = mk.items.filter((d) => DETECTOR.test(d));
      if (mk.items.length === 0 || mk.items.includes("all")) {
        errors.push(`${at}: ${name} disables every detector`);
        continue;
      }
      for (const id of mk.ids)
        if (!rows.some((r) => r.id === id))
          errors.push(`${at}: ${id} is not a row in security/triage.md`);
      const toolName = mk.tool === "slither" ? "Slither" : "Wake";
      const targets = rows.filter((r) => r.id !== null && mk.ids.includes(r.id));
      for (const det of detectors) {
        // The lines this detector is silenced on: a range ends only at an end marker that names the same detector.
        let span: number[];
        if (mk.form === "disable-next-line") span = [mk.i + 1];
        else if (mk.form === "disable-line") span = [mk.i];
        else {
          const end = markers.find(
            (e) =>
              e.i > mk.i &&
              e.tool === mk.tool &&
              (mk.tool === "slither"
                ? e.form === "disable-end" && e.items.includes(det)
                : e.form === "enable" && (e.items.length === 0 || e.items.includes(det))),
          );
          if (!end) errors.push(`${at}: ${name} ${det} has no matching end`);
          span = [];
          for (let j = mk.i + 1; j < (end ? end.i : lines.length); j++) span.push(j);
        }
        if (mk.tool === "slither" && POINTER_FREE.has(det)) continue;
        if (mk.ids.length === 0) {
          errors.push(`${at}: ${det} is disabled without a triage pointer`);
          continue;
        }
        const own = targets.filter((r) => r.detectors.includes(det));
        if (own.length === 0) {
          if (targets.length) errors.push(`${at}: ${mk.ids.join(", ")} does not triage ${det}`);
          continue;
        }
        const valid = own.filter((r) => r.tool === toolName && isVerdict(r));
        if (valid.length === 0) {
          errors.push(
            `${at}: ${own.map((r) => r.id).join(", ")} is not a ${toolName} false-positive or accepted row`,
          );
          continue;
        }
        const covered = span.filter((l) => isCode(lines[l] ?? ""));
        const locs = covered.map((l) => enclosingLocation(f.text, l + 1));
        if (covered.length === 0 || locs.some((l) => l === null))
          errors.push(`${at}: ${det} is disabled outside a function`);
        for (const loc of new Set(locs.filter((l) => l !== null)))
          if (!valid.some((r) => r.locations.includes(loc)))
            errors.push(`${at}: ${mk.ids.join(", ")} does not triage ${det} at ${loc}`);
      }
    }
  }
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
  const files = [...new Glob("src/**/*.sol").scanSync(contracts)]
    .filter((p) => !p.replaceAll("\\", "/").includes("src/vendor/"))
    .map((p) => ({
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
