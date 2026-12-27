// D4: fails on any Slither or Wake finding at medium or above whose detector and Contract.function location are not
// triaged in security/triage.md, on a triage row that no longer matches a finding (and on an empty run of either
// tool), on a duplicate triage id, and on any slither-disable or wake-disable comment in contracts/src. Findings are
// never silenced inline: Slither drops a finding when any one of its elements sits under a disable comment, so an
// inline disable could hide a later, different finding that merely lists the same function. For the same reason the
// analyser configs, command lines and Wake's environment are pinned below, and Slither triage files are refused.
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

// The analyser settings the triage rows were made under. Each analyser reads more than its report shows (detector
// lists, path filters, triage databases, subconfigs, environment variables), so a targeted setting could silence one
// finding with no triage row. The settings are therefore pinned here: changing one is a change to this gate.

/** contracts/slither.config.json, exactly: no detector list, path filter, triage database or SARIF triage. */
export const SLITHER_CONFIG = {
  include_paths: "contracts/src/(?!vendor/)",
  exclude_informational: true,
  exclude_low: true,
  foundry_out_directory: "out",
};

/** contracts/wake.toml as `Bun.TOML.parse` reads it, exactly: no detectors.exclude/only, subconfigs or [detector.*]. */
export const WAKE_CONFIG = {
  compiler: {
    solc: {
      target_version: "0.8.28",
      evm_version: "cancun",
      allow_paths: ["../node_modules"],
      remappings: [
        "forge-std/=lib/forge-std/src/",
        "solady/=../node_modules/solady/src/",
        "@chainlink/=src/vendor/chainlink/",
        "permit2/=src/vendor/permit2/",
      ],
      exclude_paths: ["node_modules", "lib", "script", "test", "out", "cache", "broadcast"],
      optimizer: { enabled: true, runs: 10000 },
    },
  },
  detectors: {
    exclude_paths: ["node_modules", "../node_modules", "lib", "script", "src/vendor"],
    ignore_paths: ["test", "script", "lib", "src/vendor"],
  },
};

/**
 * The command lines `bun run static` runs in contracts/. run-static.ts builds them from these constants and takes no
 * arguments, so a changed flag is a change to this file (tests/checks.test.ts pins the literal values).
 * Wake's minimum impact and confidence are explicit.
 */
export const SLITHER_ARGS = [
  ".",
  "--config-file",
  "slither.config.json",
  "--json",
  "slither.json",
  "--fail-none",
] as const;
export const WAKE_ARGS = [
  "detect",
  "--export",
  "json",
  "all",
  "--min-impact",
  "medium",
  "--min-confidence",
  "low",
] as const;

/**
 * Slither gets its file list from Foundry: crytic-compile runs `forge config --json` and `forge build --skip …` in
 * contracts/. Both honour every FOUNDRY_* variable (FOUNDRY_SRC, FOUNDRY_SKIP, FOUNDRY_PROFILE, FOUNDRY_LIBS, ...), so a
 * variable could drop a file from the build with no trace in the report. All of them are dropped for Slither; the
 * foundry.toml keys that decide the file list are pinned below, and Slither's own count line is checked.
 */
export function slitherEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env))
    if (v !== undefined && !/^FOUNDRY_/i.test(k)) out[k] = v;
  out.PYTHONIOENCODING = "utf-8";
  return out;
}

/** contracts/foundry.toml [profile.default]: the keys that decide which files Foundry builds, exactly. */
export const FOUNDRY_BUILD = {
  src: "src",
  test: "test",
  script: "script",
  libs: ["lib", "../node_modules"],
};

/** Slither's "analyzed (N contracts with M detectors)": N is what the build gave it, pinned. */
// 37 + IEACProxyShape (StockTokenAllowList.sol, C16) + IPoolFreeze (MarketFactory.sol, C34) + IPoolGuardian
// (HousePool.sol, C44) + StockView, IViewOf, StockViews and the three interfaces of IB20.sol (C45); PriceMath left with C32
export const SLITHER_CONTRACTS = 46;

export function foundryConfigErrors(text: string): string[] {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch (e) {
    return [`contracts/foundry.toml: not TOML (${(e as Error).message})`];
  }
  const def = (parsed as { profile?: { default?: Record<string, unknown> } }).profile?.default;
  const errors: string[] = [];
  const bad = (k: string, why: string) =>
    errors.push(
      `contracts/foundry.toml: [profile.default] ${k} ${why}; it decides which files Slither analyses (pinned in scripts/checks/check-static.ts)`,
    );
  if (!def) return ["contracts/foundry.toml: [profile.default] is missing"];
  for (const [k, v] of Object.entries(FOUNDRY_BUILD))
    if (def[k] === undefined) bad(k, "is missing");
    else if (!Bun.deepEquals(def[k], v, true)) bad(k, "differs from the pinned value");
  if (def.skip !== undefined) bad("skip", "is not allowed (it drops files from the build)");
  return errors;
}

export function slitherCountErrors(output: string): string[] {
  const counts = [...output.matchAll(/analyzed \((\d+) contracts? with (\d+) detectors?\)/g)];
  if (counts.length !== 1)
    return [
      `slither printed ${counts.length} "analyzed (N contracts with M detectors)" lines, expected 1`,
    ];
  const n = Number(counts[0]?.[1]);
  return n === SLITHER_CONTRACTS
    ? []
    : [
        `slither analysed ${n} contracts, expected ${SLITHER_CONTRACTS}: a file dropped out of (or joined) the build; update SLITHER_CONTRACTS in scripts/checks/check-static.ts if that is intended`,
      ];
}

const WHY: Record<string, string> = {
  detectors_to_exclude: "it drops detectors",
  detectors_to_run: "it limits the detectors",
  detectors_to_include: "it changes the detectors",
  triage_database: "a triage database hides findings",
  sarif_input: "SARIF triage hides findings",
  sarif_triage: "SARIF triage hides findings",
  filter_paths: "it drops findings by path",
  include_paths: "it decides which findings are reported",
  "detectors.exclude": "it drops detectors",
  "detectors.only": "it limits the detectors",
  "detectors.exclude_paths": "it drops detections by path",
  "detectors.ignore_paths": "it drops detections by path",
  subconfigs: "it loads settings from another file",
  detector: "a [detector.*] table changes a detector's options",
};

type Diff = { path: string; kind: "not allowed" | "missing" | "differs from the pinned value" };

function configDiff(actual: unknown, expected: unknown, path = ""): Diff[] {
  const isObj = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  if (isObj(actual) && isObj(expected)) {
    const keys = [...new Set([...Object.keys(actual), ...Object.keys(expected)])].sort();
    return keys.flatMap((k) => configDiff(actual[k], expected[k], path ? `${path}.${k}` : k));
  }
  if (Bun.deepEquals(actual, expected, true)) return [];
  const kind =
    expected === undefined
      ? "not allowed"
      : actual === undefined
        ? "missing"
        : "differs from the pinned value";
  return [{ path, kind }];
}

function pinErrors(file: string, actual: unknown, expected: unknown): string[] {
  return configDiff(actual, expected).map(({ path, kind }) => {
    const why = WHY[path];
    return `${file}: ${path || "(the whole file)"} ${kind}${why ? ` (${why})` : ""}; the analyser settings are pinned in scripts/checks/check-static.ts`;
  });
}

export function slitherConfigErrors(text: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return [`contracts/slither.config.json: not JSON (${(e as Error).message})`];
  }
  return pinErrors("contracts/slither.config.json", parsed, SLITHER_CONFIG);
}

export function wakeConfigErrors(text: string): string[] {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch (e) {
    return [`contracts/wake.toml: not TOML (${(e as Error).message})`];
  }
  return pinErrors("contracts/wake.toml", parsed, WAKE_CONFIG);
}

/**
 * The environment Wake runs in. Wake reads every option from a variable as well (WAKE_DETECT_EXCLUDE, WAKE_DETECT_ONLY,
 * WAKE_DETECT_IGNORE_PATHS, WAKE_DETECTOR_ALL_MIN_*, WAKE_CONFIG, ...) and a global config.toml under XDG_CONFIG_HOME,
 * so every WAKE_ variable is dropped and the config home is an empty directory.
 */
export function wakeEnv(
  env: Record<string, string | undefined>,
  emptyConfigHome: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env))
    if (v !== undefined && !/^_*WAKE_/i.test(k) && !/^XDG_CONFIG_HOME$/i.test(k)) out[k] = v;
  out.XDG_CONFIG_HOME = emptyConfigHome;
  out.PYTHONIOENCODING = "utf-8";
  return out;
}

/**
 * Slither hides a finding whose id or description is in a triage database (contracts/slither.db.json unless
 * `triage_database` names another file) or that SARIF Explorer triaged (export.sarif with export.sarif.sarifexplorer).
 */
const SLITHER_TRIAGE_FILES = ["slither.db.json", "export.sarif", "export.sarif.sarifexplorer"];

export function triageFileErrors(contractsDir: string): string[] {
  return SLITHER_TRIAGE_FILES.filter((f) => existsSync(join(contractsDir, f))).map(
    (f) =>
      `contracts/${f} exists: Slither reads it as triage and hides findings from this gate; delete it`,
  );
}

/**
 * The timelock's proposals that launch:batch made. Their ids start with 0x, and Slither's own never do, so none of them can
 * hide a finding.
 */
const PROPOSALS = /^contracts\/deployments\/\d+-proposals\.json$/;

/**
 * A committed file under contracts/ (Slither runs there and reads nothing else) it could read as a triage database: a
 * JSON list of objects with an `id` or `description`. Files elsewhere, such as API or MCP fixtures, are not scanned.
 */
export function triageDatabaseErrors(files: { path: string; text: string }[]): string[] {
  const errors: string[] = [];
  for (const f of files) {
    if (!f.path.startsWith("contracts/")) continue;
    const name = f.path.split("/").pop() ?? "";
    if (/\.(sarif|sarifexplorer)$/i.test(name) || /^slither\.db\.json$/i.test(name)) {
      errors.push(
        `${f.path}: a Slither triage file is committed; triage lives only in security/triage.md`,
      );
      continue;
    }
    if (!/^\s*\[/.test(f.text)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(f.text);
    } catch {
      continue;
    }
    if (
      Array.isArray(parsed) &&
      parsed.some(
        (e) =>
          e !== null &&
          typeof e === "object" &&
          !Array.isArray(e) &&
          ("id" in e || "description" in e) &&
          !(
            PROPOSALS.test(f.path) &&
            !("description" in e) &&
            /^0x[0-9a-f]{64}$/.test(String(e.id))
          ),
      )
    )
      errors.push(
        `${f.path}: Slither could read this as a triage database (a list of objects with an id or description); triage lives only in security/triage.md`,
      );
  }
  return errors;
}

/** Every file git tracks under contracts/, read as text (directories and submodule links are skipped). */
function trackedFiles(root: string): { path: string; text: string }[] {
  const r = Bun.spawnSync(["git", "ls-files", "-z", "contracts"], { cwd: root });
  if (r.exitCode !== 0) throw new Error(`git ls-files failed: ${r.stderr.toString()}`);
  return r.stdout
    .toString()
    .split("\0")
    .filter((p) => p && statSync(join(root, p), { throwIfNoEntry: false })?.isFile())
    .map((p) => ({ path: p, text: readFileSync(join(root, p), "utf8") }));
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
    join(contracts, "foundry.toml"),
  ];
  const newest = Math.max(...inputs.map((p) => statSync(p).mtimeMs));
  for (const p of [slitherPath, wakePath])
    if (statSync(p).mtimeMs < newest)
      errors.push(
        `${p} is older than the contracts or the analyser config: run \`bun run static\``,
      );
  errors.push(
    ...slitherConfigErrors(readFileSync(join(contracts, "slither.config.json"), "utf8")),
    ...wakeConfigErrors(readFileSync(join(contracts, "wake.toml"), "utf8")),
    ...foundryConfigErrors(readFileSync(join(contracts, "foundry.toml"), "utf8")),
    ...triageFileErrors(contracts),
    ...triageDatabaseErrors(trackedFiles(root)),
  );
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
