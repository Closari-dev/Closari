// Runs one release-matrix entry: prints and keeps its seed, times it, checks from forge's own JSON that the strength
// it ran at is the strength the matrix asked for, and writes a result file for the summary.
//   bun run scripts/release/run-suite.ts --name inv-PoolInvariant-3 --label candidate --out release-result.json
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Entry, readSources, releaseMatrix } from "./matrix.ts";

export type Result = {
  name: string;
  kind: string;
  path: string;
  label: string;
  commit: string;
  runs: number;
  depth: number;
  shard: number;
  shards: number;
  seed: string;
  seconds: number;
  result: "pass" | "fail";
  date: string;
  /** What forge reported: the runs (and for invariants the depth) every test ran at, and how many tests ran. */
  observedRuns: number;
  observedDepth: number;
  tests: number;
  /** True when --runs replaced the matrix's strength (smoke runs only); the summary refuses such a result. */
  overridden: boolean;
  errors: string[];
};

export function forgeCommand(e: Entry): { argv: string[]; env: Record<string, string> } {
  const argv = ["forge", "test", "--match-path", e.path, "-vv"];
  if (e.matchTest) argv.push("--match-test", e.matchTest);
  const env: Record<string, string> = { FOUNDRY_PROFILE: e.profile };
  if (e.kind === "invariant") {
    env.FOUNDRY_INVARIANT_RUNS = String(e.runs);
    env.FOUNDRY_INVARIANT_DEPTH = String(e.depth);
  } else env.FOUNDRY_FUZZ_RUNS = String(e.runs);
  return { argv, env };
}

export const newSeed = (): string => `0x${randomBytes(16).toString("hex")}`;

type ForgeTest = {
  status?: string;
  reason?: string | null;
  counterexample?: unknown;
  kind?: Record<string, { runs?: number; calls?: number }>;
};
type ForgeJson = Record<string, { test_results?: Record<string, ForgeTest> }>;

/** Compares forge's `--json` report with the entry: tests ran, all passed, every runs (and depth) as expected. */
export function verifyForge(
  e: Entry,
  json: ForgeJson,
): { errors: string[]; tests: number; observedRuns: number; observedDepth: number } {
  const errors: string[] = [];
  const runs = new Set<number>();
  const depths = new Set<number>();
  let tests = 0;
  for (const [suite, v] of Object.entries(json))
    for (const [fn, t] of Object.entries(v.test_results ?? {})) {
      tests++;
      const id = `${suite} ${fn}`;
      if (t.status !== "Success")
        errors.push(
          `${id}: ${t.status ?? "no status"}${t.reason ? ` (${t.reason})` : ""}${t.counterexample ? ` counterexample ${JSON.stringify(t.counterexample)}` : ""}`,
        );
      const fuzz = t.kind?.Fuzz;
      const inv = t.kind?.Invariant;
      if (e.kind === "invariant") {
        if (!inv) errors.push(`${id}: not an invariant run`);
        else if (inv.runs === undefined || !inv.calls) errors.push(`${id}: no run or call count`);
        else {
          runs.add(inv.runs);
          depths.add(inv.calls / inv.runs);
        }
      } else if (fuzz?.runs !== undefined) runs.add(fuzz.runs);
      else if (e.kind === "fuzz") errors.push(`${id}: not a fuzz run`);
    }
  if (tests === 0) errors.push("no test ran (forge matched nothing)");
  if (e.kind !== "ffi" || runs.size > 0) {
    if (runs.size !== 1 || !runs.has(e.runs))
      errors.push(`runs observed ${[...runs].join("/") || "none"}, expected ${e.runs}`);
  }
  if (e.kind === "invariant" && (depths.size !== 1 || !depths.has(e.depth)))
    errors.push(`depth observed ${[...depths].join("/") || "none"}, expected ${e.depth}`);
  return {
    errors,
    tests,
    observedRuns: runs.size === 1 ? ([...runs][0] ?? 0) : 0,
    observedDepth: depths.size === 1 ? ([...depths][0] ?? 0) : 0,
  };
}

/** Last JSON object line on forge's stdout (compiler output, if any, comes before it). */
export function parseForgeJson(stdout: string): ForgeJson {
  const line = stdout
    .split("\n")
    .reverse()
    .find((l) => l.startsWith("{"));
  if (!line) throw new Error("forge printed no JSON report");
  return JSON.parse(line) as ForgeJson;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
}

/** Smoke only: inline release values beat the environment, so a smaller run needs them rewritten for its duration. */
function withSmokeRuns<T>(file: string, runs: number, fn: () => T): T {
  const original = readFileSync(file, "utf8");
  const patched = original.replace(/(release\.(?:invariant|fuzz)\.runs\s*=\s*)\d+/g, `$1${runs}`);
  writeFileSync(file, patched);
  try {
    return fn();
  } finally {
    writeFileSync(file, original);
  }
}

if (import.meta.main) {
  const contracts = join(import.meta.dir, "..", "..", "contracts");
  const name = arg("name");
  const found = releaseMatrix(readSources(contracts)).find((x) => x.name === name);
  if (!found) {
    console.error(`no release-matrix entry named ${name}`);
    process.exit(2);
  }
  // --runs is for smoke-testing the pipeline only; it is refused on CI and the result is marked so the summary refuses it.
  const override = arg("runs");
  if (override !== undefined && process.env.GITHUB_ACTIONS) {
    console.error("--runs is for local smoke runs only");
    process.exit(2);
  }
  const e: Entry = { ...found, runs: override === undefined ? found.runs : Number(override) };
  const seed = arg("seed") ?? newSeed();
  const { argv, env } = forgeCommand(e);
  console.log(
    `release run ${e.name}: ${e.path} ${e.runs} runs${e.depth ? ` × ${e.depth}` : ""}, seed ${seed}`,
  );
  const t0 = performance.now();
  const run = () =>
    Bun.spawnSync([...argv, "--json"], {
      cwd: contracts,
      env: { ...process.env, ...env, FOUNDRY_FUZZ_SEED: seed },
      stdout: "pipe",
      stderr: "inherit",
    });
  const p = override === undefined ? run() : withSmokeRuns(join(contracts, e.path), e.runs, run);
  const stdout = p.stdout.toString();
  let verified: ReturnType<typeof verifyForge>;
  try {
    verified = verifyForge(e, parseForgeJson(stdout));
  } catch (err) {
    verified = { errors: [String(err)], tests: 0, observedRuns: 0, observedDepth: 0 };
  }
  if (p.exitCode !== 0) verified.errors.push(`forge exited with ${p.exitCode}`);
  for (const m of verified.errors) console.error(`release check: ${m}`);
  const commit =
    process.env.GITHUB_SHA ?? Bun.spawnSync(["git", "rev-parse", "HEAD"]).stdout.toString().trim();
  const result: Result = {
    name: e.name,
    kind: e.kind,
    path: e.path,
    label: arg("label") ?? "local",
    commit,
    runs: e.runs,
    depth: e.depth,
    shard: e.shard,
    shards: e.shards,
    seed,
    seconds: Math.round((performance.now() - t0) / 1000),
    result: verified.errors.length === 0 ? "pass" : "fail",
    date: new Date().toISOString().slice(0, 10),
    observedRuns: verified.observedRuns,
    observedDepth: verified.observedDepth,
    tests: verified.tests,
    overridden: override !== undefined,
    errors: verified.errors,
  };
  writeFileSync(arg("out") ?? "release-result.json", `${JSON.stringify(result, null, 2)}\n`);
  console.log(
    `seed ${seed}: ${result.result} in ${result.seconds} s (${result.tests} tests, ${result.observedRuns} runs${result.observedDepth ? ` × ${result.observedDepth}` : ""} observed)`,
  );
  process.exit(result.result === "pass" ? 0 : 1);
}
