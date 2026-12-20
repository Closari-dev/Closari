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

/** Rows of the "Coverage per-file exceptions" table: file → floors (fractions). */
export function parseExceptions(md: string): Record<string, Floors> {
  const start = md.indexOf("## Coverage per-file exceptions");
  if (start < 0) return {};
  const out: Record<string, Floors> = {};
  for (const line of md.slice(start).split("\n").slice(1)) {
    if (line.startsWith("## ")) break;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    const file = /`([^`]+\.sol)`/.exec(cells[0] ?? "")?.[1];
    if (!file) continue;
    out[file] = { lines: Number(cells[1]) / 100, branches: Number(cells[2]) / 100 };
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

if (import.meta.main) {
  const lcov = readFileSync(process.argv[2] ?? "contracts/lcov.info", "utf8");
  const triage = readFileSync(join(import.meta.dir, "..", "..", "security", "triage.md"), "utf8");
  const files = coverageByFile(lcov);
  const ex = parseExceptions(triage);
  for (const f of files)
    console.log(
      `${f.file.padEnd(34)} lines ${pct(ratio(f.lh, f.lf)).padStart(8)} (${f.lh}/${f.lf})  branches ${pct(ratio(f.brh, f.brf)).padStart(8)} (${f.brh}/${f.brf})${ex[f.file] ? "  [triaged floor]" : ""}`,
    );
  const c = coverageOf(lcov);
  console.log(
    `total: lines ${pct(c.lines)}  branches ${pct(c.branches)}  over ${files.length} files`,
  );
  const errors = perFileFailures(files, ex);
  if (c.lines < OVERALL_FLOOR || c.branches < OVERALL_FLOOR)
    errors.unshift("overall coverage below 95% (Backend §10)");
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
}
