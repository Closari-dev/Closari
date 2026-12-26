// Release-strength matrix (M8 spec D5, §5.2), derived from the test sources so that no suite can be left out.
// Inline forge-config keys are profile-scoped (default., nightly., release.), but an inline `default.` value still
// applies under FOUNDRY_PROFILE=release and beats the FOUNDRY_* environment. A test with a cheap `default.` cap must
// therefore carry a `release.` override (matrixGaps checks this), and for invariants that inline value is the shard size.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const INVARIANT_RUNS = 50_000;
export const INVARIANT_DEPTH = 200;
export const FUZZ_RUNS = 100_000;
export const FFI_RUNS = 10_000;
/**
 * Shards for an invariant suite without an inline `release.invariant.runs`: each shard runs INVARIANT_RUNS / shards with
 * its own seed. A suite whose invariants carry an inline release value is sharded by that value instead.
 */
export const SHARDS: Readonly<Record<string, number>> = {
  "test/LMSRMarketInvariant.t.sol": 5,
};
export const DEFAULT_SHARDS = 5;
/** Fuzz files run as one job per testFuzz function (a file whose 100,000-run job would exceed the time limit). */
export const SPLIT_FUZZ: ReadonlySet<string> = new Set<string>();
/** ffi files run as this many jobs per file (each with its own seed), when 10,000 runs in one job is too slow. */
export const FFI_SHARDS = 1;
/** Suites left out of the matrix on purpose. Anything else with an invariant or a fuzz test must be in it. */
export const EXCLUDED: Readonly<Record<string, string>> = {
  "test/fork/":
    "fork suites need RPC_8453 and run in the fork job (contracts:test:fork); they skip without it",
  "test/replay/":
    "logic replay of committed data: deterministic, no fuzz or invariant tests (runs in contracts:test)",
};

export type Kind = "invariant" | "fuzz" | "ffi";
export type Entry = {
  name: string;
  kind: Kind;
  path: string;
  profile: "release" | "ffi";
  runs: number;
  depth: number;
  shard: number;
  shards: number;
  matchTest: string | null;
};
export type Source = { path: string; text: string };

const stem = (p: string) => (p.split("/").pop() ?? p).replace(/\.t\.sol$/, "");
const one = { shard: 1, shards: 1 };
export const excluded = (path: string): boolean =>
  Object.keys(EXCLUDED).some((p) => path.startsWith(p));
/** forge runs any function named invariant* as an invariant, and any test function with parameters as a fuzz test. */
export const HAS_INVARIANT = /function\s+invariant/;
export const PARAM_TEST = /function\s+(test\w*)\s*\(\s*[^)\s]/g;
const FUZZ_FN = /function\s+testFuzz/;

/** Inline `/// forge-config: <profile>.<key> = <value>` lines, grouped by run of consecutive lines (one per test). */
export function configBlocks(text: string): Map<string, string>[] {
  const blocks: Map<string, string>[] = [];
  let cur: Map<string, string> | null = null;
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*\/\/\/\s*forge-config:\s*([\w.]+)\s*=\s*(.+?)\s*$/);
    if (m?.[1] && m[2]) {
      cur ??= new Map();
      cur.set(m[1], m[2]);
    } else if (cur) {
      blocks.push(cur);
      cur = null;
    }
  }
  if (cur) blocks.push(cur);
  return blocks;
}

/** The inline release.invariant.runs of a file (all of them must agree), or null when there is none. */
export function inlineRelease(text: string): number | null {
  const v = new Set(configBlocks(text).flatMap((b) => b.get("release.invariant.runs") ?? []));
  const n = v.size === 1 ? Number([...v][0]) : Number.NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function releaseMatrix(sources: Source[]): Entry[] {
  const out: Entry[] = [];
  for (const s of [...sources].sort((a, b) => a.path.localeCompare(b.path))) {
    if (excluded(s.path)) continue;
    const name = stem(s.path);
    if (s.path.startsWith("test/ffi/")) {
      for (let k = 1; k <= FFI_SHARDS; k++)
        out.push({
          name: FFI_SHARDS === 1 ? `ffi-${name}` : `ffi-${name}-${k}`,
          kind: "ffi",
          path: s.path,
          profile: "ffi",
          runs: Math.ceil(FFI_RUNS / FFI_SHARDS),
          depth: 0,
          shard: k,
          shards: FFI_SHARDS,
          matchTest: null,
        });
      continue;
    }
    if (HAS_INVARIANT.test(s.text)) {
      const per =
        inlineRelease(s.text) ?? Math.ceil(INVARIANT_RUNS / (SHARDS[s.path] ?? DEFAULT_SHARDS));
      const shards = Math.ceil(INVARIANT_RUNS / per);
      for (let k = 1; k <= shards; k++)
        out.push({
          name: `inv-${name}-${k}`,
          kind: "invariant",
          path: s.path,
          profile: "release",
          runs: per,
          depth: INVARIANT_DEPTH,
          shard: k,
          shards,
          matchTest: "^invariant",
        });
    }
    if (!FUZZ_FN.test(s.text)) continue;
    const fuzz = {
      kind: "fuzz" as const,
      path: s.path,
      profile: "release" as const,
      runs: FUZZ_RUNS,
      depth: 0,
      ...one,
    };
    if (SPLIT_FUZZ.has(s.path))
      for (const m of s.text.matchAll(/function\s+(testFuzz\w*)/g))
        out.push({ ...fuzz, name: `fuzz-${name}-${m[1]}`, matchTest: `^${m[1]}$` });
    else out.push({ ...fuzz, name: `fuzz-${name}`, matchTest: "^testFuzz" });
  }
  return out;
}

/**
 * Everything that would let a suite run below release strength or not run at all, over every test source
 * (the sources of the whole contracts/test tree, not only the files the matrix selects).
 */
export function matrixGaps(sources: Source[], matrix: Entry[]): string[] {
  const errors: string[] = [];
  const inMatrix = new Set(matrix.map((e) => e.path));
  for (const s of sources) {
    const params = [...s.text.matchAll(PARAM_TEST)].map((m) => m[1] ?? "");
    const needs = HAS_INVARIANT.test(s.text) || params.length > 0;
    if (!inMatrix.has(s.path)) {
      if (needs && !excluded(s.path))
        errors.push(
          `${s.path}: has an invariant or a fuzz test but is neither in the release matrix nor in EXCLUDED`,
        );
      continue;
    }
    for (const p of params)
      if (!p.startsWith("testFuzz") && !s.path.startsWith("test/ffi/"))
        errors.push(
          `${s.path}: ${p} takes parameters (a fuzz test) but is not named testFuzz*, so the matrix would not run it`,
        );
    const profile = matrix.find((e) => e.path === s.path)?.profile ?? "release";
    for (const b of configBlocks(s.text)) {
      for (const [k, v] of b) {
        if (!k.startsWith("default.")) continue;
        const key = k.slice("default.".length);
        const over = b.get(`${profile}.${key}`);
        if (over === undefined)
          errors.push(
            `${s.path}: inline ${k} = ${v} also applies under the ${profile} profile; add a ${profile}.${key} override`,
          );
      }
      const runs = b.get("release.fuzz.runs");
      if (runs !== undefined && Number(runs) !== FUZZ_RUNS)
        errors.push(`${s.path}: inline release.fuzz.runs = ${runs}, expected ${FUZZ_RUNS}`);
      const depth = b.get("release.invariant.depth");
      if (depth !== undefined && Number(depth) !== INVARIANT_DEPTH)
        errors.push(
          `${s.path}: inline release.invariant.depth = ${depth}, expected ${INVARIANT_DEPTH}`,
        );
      if (b.has("release.invariant.runs") && !b.has("release.invariant.depth"))
        errors.push(`${s.path}: inline release.invariant.runs without release.invariant.depth`);
    }
    if (matrix.some((e) => e.path === s.path && e.kind === "invariant")) {
      const runs = new Set(
        configBlocks(s.text).flatMap((b) => b.get("release.invariant.runs") ?? []),
      );
      if (runs.size > 1)
        errors.push(
          `${s.path}: inline release.invariant.runs values disagree (${[...runs].join(", ")})`,
        );
    }
  }
  return errors;
}

function walk(dir: string, rel: string, out: Source[]): void {
  for (const f of readdirSync(join(dir, rel)).sort()) {
    const p = `${rel}/${f}`;
    if (statSync(join(dir, p)).isDirectory()) walk(dir, p, out);
    else if (f.endsWith(".t.sol")) out.push({ path: p, text: readFileSync(join(dir, p), "utf8") });
  }
}

/** Every `.t.sol` under contracts/test, recursively. */
export function readSources(contractsDir: string): Source[] {
  const out: Source[] = [];
  walk(contractsDir, "test", out);
  return out;
}

if (import.meta.main) {
  const sources = readSources(join(import.meta.dir, "..", "..", "contracts"));
  const m = releaseMatrix(sources);
  const gaps = matrixGaps(sources, m);
  if (gaps.length) {
    for (const g of gaps) console.error(g);
    process.exit(1);
  }
  if (process.argv.includes("--json")) console.log(JSON.stringify({ name: m.map((e) => e.name) }));
  else for (const e of m) console.log(`${e.name}\t${e.path}\t${e.runs} x ${e.depth || "-"}`);
}
