// Turns the release workflow's result files into rows for security/release-runs.md.
//   bun run scripts/release/summarize.ts <dir with result JSON files>
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { type Entry, INVARIANT_RUNS, readSources, releaseMatrix } from "./matrix.ts";
import type { Result } from "./run-suite.ts";

const n = (x: number) => x.toLocaleString("en-US");

export function duration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h) return `${h} h ${String(m).padStart(2, "0")} min`;
  if (m) return `${m} min ${String(s).padStart(2, "0")} s`;
  return `${s} s`;
}

export function rows(results: Result[]): string[] {
  return [...results]
    .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }))
    .map(
      (r) =>
        `| ${r.date} | ${r.label} | ${r.commit.slice(0, 10)} | ${r.path} | ${r.shard}/${r.shards} | ${n(r.runs)} × ${r.depth || "-"} | \`${r.seed}\` | ${duration(r.seconds)} | ${r.result} |`,
    );
}

export function suiteTotals(results: Result[]): { lines: string[]; ok: boolean } {
  const by = new Map<string, Result[]>();
  for (const r of results)
    by.set(`${r.path}|${r.kind}`, [...(by.get(`${r.path}|${r.kind}`) ?? []), r]);
  let ok = true;
  const lines: string[] = [];
  for (const [key, rs] of [...by.entries()].sort()) {
    const [path, kind] = key.split("|");
    const runs = rs.reduce((a, r) => a + r.runs, 0);
    const pass = rs.every((r) => r.result === "pass");
    const short = kind === "invariant" && runs < INVARIANT_RUNS;
    if (!pass || short) ok = false;
    lines.push(
      `- ${path} (${kind}): ${n(runs)} runs${rs[0]?.depth ? ` × ${rs[0].depth}` : ""} in ${rs.length} jobs, ${pass ? "all pass" : "FAILED"}${short ? `, below ${n(INVARIANT_RUNS)}` : ""}`,
    );
  }
  return { lines, ok };
}

const FIELDS: Record<string, "string" | "number" | "boolean"> = {
  name: "string",
  kind: "string",
  path: "string",
  label: "string",
  commit: "string",
  runs: "number",
  depth: "number",
  shard: "number",
  shards: "number",
  seed: "string",
  seconds: "number",
  result: "string",
  date: "string",
  observedRuns: "number",
  observedDepth: "number",
  tests: "number",
  overridden: "boolean",
};

/** Every problem that makes a set of result files not a valid release run of the expected matrix. */
export function validate(results: unknown[], expected: Entry[]): string[] {
  const errors: string[] = [];
  if (results.length === 0) return ["no result files: nothing ran, or the artefacts are missing"];
  const good: Result[] = [];
  results.forEach((raw, i) => {
    const r = raw as Record<string, unknown>;
    const bad = Object.entries(FIELDS).filter(
      ([k, ty]) => typeof r?.[k] !== ty || (ty === "number" && !Number.isFinite(r[k])),
    );
    if (bad.length)
      errors.push(
        `result ${i + 1} (${String(r?.name)}): invalid field ${bad.map(([k]) => k).join(", ")}`,
      );
    else good.push(r as unknown as Result);
  });
  const byName = new Map<string, Result[]>();
  for (const r of good) byName.set(r.name, [...(byName.get(r.name) ?? []), r]);
  const names = new Set(expected.map((e) => e.name));
  for (const e of expected) {
    const rs = byName.get(e.name) ?? [];
    if (rs.length === 0)
      errors.push(`${e.name}: no result (the job did not finish, or was cancelled)`);
    else if (rs.length > 1) errors.push(`${e.name}: ${rs.length} results, expected one`);
    const r = rs[0];
    if (!r || rs.length !== 1) continue;
    for (const k of ["kind", "path", "runs", "depth", "shard", "shards"] as const)
      if (r[k] !== e[k]) errors.push(`${e.name}: ${k} is ${r[k]}, the matrix says ${e[k]}`);
    if (r.overridden) errors.push(`${e.name}: run with a --runs override`);
    if (r.observedRuns !== e.runs)
      errors.push(`${e.name}: forge ran ${r.observedRuns} runs, expected ${e.runs}`);
    if (e.kind === "invariant" && r.observedDepth !== e.depth)
      errors.push(`${e.name}: forge ran depth ${r.observedDepth}, expected ${e.depth}`);
    if (r.tests < 1) errors.push(`${e.name}: no test ran`);
    if (r.result !== "pass") errors.push(`${e.name}: ${r.result}`);
  }
  for (const r of good) if (!names.has(r.name)) errors.push(`${r.name}: not in the release matrix`);
  const commits = new Set(good.map((r) => r.commit));
  if (commits.size > 1) errors.push(`results from ${commits.size} different commits`);
  const labels = new Set(good.map((r) => r.label));
  if (labels.size > 1) errors.push(`results with ${labels.size} different labels`);
  return errors;
}

if (import.meta.main) {
  const dir = process.argv[2] ?? "results";
  let results: Result[] = [];
  try {
    results = [...new Glob("**/*.json").scanSync(dir)].map(
      (f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Result,
    );
  } catch (err) {
    console.log(`cannot read results from ${dir}: ${err}`);
  }
  const contracts = join(import.meta.dir, "..", "..", "contracts");
  const errors = validate(results, releaseMatrix(readSources(contracts)));
  const wellFormed = results.filter((r) =>
    Object.entries(FIELDS).every(([k, ty]) => typeof (r as Record<string, unknown>)?.[k] === ty),
  );
  const totals = suiteTotals(wellFormed);
  console.log(
    "| Date | Label | Commit | Suite | Shard | Runs × depth | Seed | Wall time | Result |",
  );
  console.log("|---|---|---|---|---|---|---|---|---|");
  for (const r of rows(wellFormed)) console.log(r);
  console.log("");
  for (const l of totals.lines) console.log(l);
  if (errors.length) {
    console.log("");
    console.log("Release run INVALID:");
    for (const m of errors) console.log(`- ${m}`);
  }
  if (!totals.ok || errors.length) process.exit(1);
}
