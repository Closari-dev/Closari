// Runs one release-matrix entry: prints and keeps its seed, times it and writes a result file for the summary.
//   bun run scripts/release/run-suite.ts --name inv-PoolInvariant-3 --label candidate --out release-result.json
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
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

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
}

if (import.meta.main) {
  const contracts = join(import.meta.dir, "..", "..", "contracts");
  const name = arg("name");
  const found = releaseMatrix(readSources(contracts)).find((x) => x.name === name);
  if (!found) {
    console.error(`no release-matrix entry named ${name}`);
    process.exit(2);
  }
  // --runs is for smoke-testing the pipeline only; the result file records the runs actually made.
  const e: Entry = { ...found, runs: Number(arg("runs") ?? found.runs) };
  const seed = arg("seed") ?? newSeed();
  const { argv, env } = forgeCommand(e);
  console.log(
    `release run ${e.name}: ${e.path} ${e.runs} runs${e.depth ? ` × ${e.depth}` : ""}, seed ${seed}`,
  );
  const t0 = performance.now();
  const p = Bun.spawnSync(argv, {
    cwd: contracts,
    env: { ...process.env, ...env, FOUNDRY_FUZZ_SEED: seed },
    stdout: "inherit",
    stderr: "inherit",
  });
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
    result: p.exitCode === 0 ? "pass" : "fail",
    date: new Date().toISOString().slice(0, 10),
  };
  writeFileSync(arg("out") ?? "release-result.json", `${JSON.stringify(result, null, 2)}\n`);
  console.log(`seed ${seed}: ${result.result} in ${result.seconds} s`);
  process.exit(p.exitCode ?? 1);
}
