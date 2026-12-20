// D6: ≥95% line and branch coverage over contracts/src and ≥90% per file (vendor, test and script excluded), from
// forge's lcov output. A file below 90% needs a row in security/triage.md "Coverage per-file exceptions".
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type FileCov = { file: string; lf: number; lh: number; brf: number; brh: number };
export type Floors = { lines: number; branches: number };
export const OVERALL_FLOOR = 0.95;
export const FILE_FLOOR = 0.9;

// Only this repo's contracts/src: not dependencies whose own layout also contains src/ (node_modules/solady/src).
const own = (p: string) =>
  /^(.*\/contracts\/)?src\//.test(p) && !p.includes("node_modules") && !p.includes("/vendor/");

export function coverageByFile(lcov: string): FileCov[] {
  const out: FileCov[] = [];
  let cur: FileCov | null = null;
  for (const line of lcov.split("\n")) {
    const i = line.indexOf(":");
    const k = i < 0 ? line.trim() : line.slice(0, i);
    const v = i < 0 ? "" : line.slice(i + 1).trim();
    if (k === "SF") {
      const p = v.replaceAll("\\", "/");
      cur = own(p)
        ? { file: p.replace(/^.*\/contracts\//, ""), lf: 0, lh: 0, brf: 0, brh: 0 }
        : null;
      if (cur) out.push(cur);
    } else if (k === "end_of_record") cur = null;
    else if (cur && k === "LF") cur.lf += Number(v);
    else if (cur && k === "LH") cur.lh += Number(v);
    else if (cur && k === "BRF") cur.brf += Number(v);
    else if (cur && k === "BRH") cur.brh += Number(v);
  }
  return out;
}

const ratio = (hit: number, found: number) => (found ? hit / found : 1);
const pct = (r: number) => `${(r * 100).toFixed(2)}%`;

export function coverageOf(lcov: string): { lines: number; branches: number; files: string[] } {
  const f = coverageByFile(lcov);
  const sum = (k: "lf" | "lh" | "brf" | "brh") => f.reduce((a, x) => a + x[k], 0);
  return {
    lines: ratio(sum("lh"), sum("lf")),
    branches: ratio(sum("brh"), sum("brf")),
    files: f.map((x) => x.file),
  };
}

export type Exception = Floors & { lh: number; lf: number; brh: number; brf: number };

/** Files with no executable code: forge lists nothing for them. Anything else missing from the lcov fails. */
export const NO_CODE = ["src/lib/Constants.sol"];

/** The coverage command, exactly. Its regex is anchored so it drops only contracts/test, /script and src/vendor. */
export const COVERAGE_COMMAND =
  "FOUNDRY_PROFILE=coverage forge coverage --ir-minimum --report lcov --no-match-path 'test/{fork,ffi}/*' --no-match-coverage '^(test/|script/|src/vendor/)'";

export function coverageCommandErrors(packageJson: string): string[] {
  const cmd = (JSON.parse(packageJson) as { scripts?: Record<string, string> }).scripts?.coverage;
  return cmd === COVERAGE_COMMAND
    ? []
    : [
        `contracts/package.json "coverage" must be exactly \`${COVERAGE_COMMAND}\` (pinned in scripts/checks/check-coverage.ts), not \`${cmd}\``,
      ];
}

/** The files lcov must list: tracked contracts/src sources, without vendor, interfaces and NO_CODE. */
export function expectedSources(tracked: string[]): string[] {
  return tracked
    .filter((p) => p.startsWith("contracts/src/") && p.endsWith(".sol"))
    .map((p) => p.slice("contracts/".length))
    .filter((p) => !p.startsWith("src/vendor/") && !p.startsWith("src/interfaces/"))
    .filter((p) => !NO_CODE.includes(p));
}

export function sourceErrors(files: FileCov[], expected: string[]): string[] {
  if (files.length === 0)
    return ["the lcov lists no contracts/src file: an empty report passes nothing"];
  const have = new Set(files.map((f) => f.file));
  return expected
    .filter((f) => !have.has(f))
    .map((f) => `${f} is missing from the lcov: no coverage was measured for it`);
}

const num = (
  cell: string | undefined,
  what: string,
  file: string,
  max = Number.POSITIVE_INFINITY,
) => {
  if (!/^\d+(\.\d+)?$/.test(cell ?? "") || Number(cell) > max)
    throw new Error(
      `triage.md coverage exceptions: ${file}: ${what} "${cell ?? ""}" is not a number in range`,
    );
  return Number(cell);
};
const pair = (cell: string | undefined, what: string, file: string): [number, number] => {
  const m = /^(\d+)\/(\d+)$/.exec(cell ?? "");
  if (!m || Number(m[1]) > Number(m[2]))
    throw new Error(
      `triage.md coverage exceptions: ${file}: ${what} "${cell ?? ""}" is not hit/found`,
    );
  return [Number(m[1]), Number(m[2])];
};

/**
 * Rows of the "Coverage per-file exceptions" table: file, lines floor %, branches floor %, lines hit/found, branches
 * hit/found. A malformed cell throws: a floor read as 0 or NaN would switch the check off.
 */
export function parseExceptions(md: string): Record<string, Exception> {
  const start = md.indexOf("## Coverage per-file exceptions");
  if (start < 0) return {};
  const out: Record<string, Exception> = {};
  for (const line of md.slice(start).split("\n").slice(1)) {
    if (line.startsWith("## ")) break;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    const file = /`([^`]+\.sol)`/.exec(cells[0] ?? "")?.[1];
    if (!file) continue;
    const [lh, lf] = pair(cells[3], "lines hit/found", file);
    const [brh, brf] = pair(cells[4], "branches hit/found", file);
    out[file] = {
      lines: num(cells[1], "lines floor", file, 100) / 100,
      branches: num(cells[2], "branches floor", file, 100) / 100,
      lh,
      lf,
      brh,
      brf,
    };
  }
  return out;
}

export function perFileFailures(files: FileCov[], exceptions: Record<string, Floors>): string[] {
  const out: string[] = [];
  for (const f of files) {
    const floor = exceptions[f.file] ?? { lines: FILE_FLOOR, branches: FILE_FLOOR };
    const l = ratio(f.lh, f.lf);
    const b = ratio(f.brh, f.brf);
    if (l < floor.lines) out.push(`${f.file}: lines ${pct(l)} below ${pct(floor.lines)}`);
    if (b < floor.branches) out.push(`${f.file}: branches ${pct(b)} below ${pct(floor.branches)}`);
  }
  return out;
}

/** A row must name a measured file, still be needed (below the default floor) and pin the measured counts exactly. */
export function exceptionErrors(files: FileCov[], exceptions: Record<string, Exception>): string[] {
  const out: string[] = [];
  for (const [file, e] of Object.entries(exceptions)) {
    const f = files.find((x) => x.file === file);
    if (!f) {
      out.push(`${file}: exception row for a file that is not in the lcov`);
      continue;
    }
    if (ratio(f.lh, f.lf) >= FILE_FLOOR && ratio(f.brh, f.brf) >= FILE_FLOOR)
      out.push(`${file}: stale exception row, the file is at or above ${pct(FILE_FLOOR)} on both`);
    if (f.lh !== e.lh || f.lf !== e.lf)
      out.push(`${file}: lines are ${f.lh}/${f.lf}, the exception row pins ${e.lh}/${e.lf}`);
    if (f.brh !== e.brh || f.brf !== e.brf)
      out.push(`${file}: branches are ${f.brh}/${f.brf}, the exception row pins ${e.brh}/${e.brf}`);
  }
  return out;
}

export function gate(input: {
  lcov: string;
  triage: string;
  tracked: string[];
  packageJson: string;
}): { lines: string[]; errors: string[] } {
  const files = coverageByFile(input.lcov);
  const ex = parseExceptions(input.triage);
  const lines = files.map(
    (f) =>
      `${f.file.padEnd(34)} lines ${pct(ratio(f.lh, f.lf)).padStart(8)} (${f.lh}/${f.lf})  branches ${pct(ratio(f.brh, f.brf)).padStart(8)} (${f.brh}/${f.brf})${ex[f.file] ? "  [triaged floor]" : ""}`,
  );
  const c = coverageOf(input.lcov);
  lines.push(
    `total: lines ${pct(c.lines)}  branches ${pct(c.branches)}  over ${files.length} files`,
  );
  const errors = [
    ...coverageCommandErrors(input.packageJson),
    ...sourceErrors(files, expectedSources(input.tracked)),
    ...exceptionErrors(files, ex),
    ...perFileFailures(files, ex),
  ];
  if (c.lines < OVERALL_FLOOR || c.branches < OVERALL_FLOOR)
    errors.unshift("overall coverage below 95% (Backend §10)");
  return { lines, errors };
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..", "..");
  const tracked = Bun.spawnSync(["git", "ls-files", "-z", "contracts/src"], { cwd: root });
  if (tracked.exitCode !== 0) throw new Error(`git ls-files failed: ${tracked.stderr.toString()}`);
  const r = gate({
    lcov: readFileSync(process.argv[2] ?? "contracts/lcov.info", "utf8"),
    triage: readFileSync(join(root, "security", "triage.md"), "utf8"),
    tracked: tracked.stdout.toString().split("\0").filter(Boolean),
    packageJson: readFileSync(join(root, "contracts", "package.json"), "utf8"),
  });
  for (const l of r.lines) console.log(l);
  if (r.errors.length) {
    console.error(r.errors.join("\n"));
    process.exit(1);
  }
}
