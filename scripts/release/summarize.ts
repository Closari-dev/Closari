// Turns the release workflow's result files into rows for security/release-runs.md.
//   bun run scripts/release/summarize.ts <dir with result JSON files>
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { INVARIANT_RUNS } from "./matrix.ts";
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

if (import.meta.main) {
  const dir = process.argv[2] ?? "results";
  const results = [...new Glob("**/*.json").scanSync(dir)].map(
    (f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Result,
  );
  const totals = suiteTotals(results);
  console.log(
    "| Date | Label | Commit | Suite | Shard | Runs × depth | Seed | Wall time | Result |",
  );
  console.log("|---|---|---|---|---|---|---|---|---|");
  for (const r of rows(results)) console.log(r);
  console.log("");
  for (const l of totals.lines) console.log(l);
  if (!totals.ok) process.exit(1);
}
