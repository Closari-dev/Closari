// Release-strength matrix (M8 spec D5, §5.2), derived from the test sources so that no suite can be left out.
// Inline forge-config keys are profile-scoped (default., nightly.), so FOUNDRY_PROFILE=release overrides them all.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const INVARIANT_RUNS = 50_000;
export const INVARIANT_DEPTH = 200;
export const FUZZ_RUNS = 100_000;
export const FFI_RUNS = 10_000;
/** Shards per invariant suite; each shard runs INVARIANT_RUNS / shards with its own seed (sized in Task 4 Step 6). */
export const SHARDS: Readonly<Record<string, number>> = {
  "test/LMSRMarketInvariant.t.sol": 5,
  "test/PoolInvariant.t.sol": 10,
  "test/SettlementOracleInvariant.t.sol": 5,
};
export const DEFAULT_SHARDS = 5;
/** Fuzz files run as one job per testFuzz function (a file whose 100,000-run job would exceed the time limit). */
export const SPLIT_FUZZ: ReadonlySet<string> = new Set<string>();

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

export function releaseMatrix(sources: Source[]): Entry[] {
  const out: Entry[] = [];
  for (const s of [...sources].sort((a, b) => a.path.localeCompare(b.path))) {
    if (s.path.startsWith("test/fork/") || s.path.startsWith("test/replay/")) continue;
    const name = stem(s.path);
    if (s.path.startsWith("test/ffi/")) {
      out.push({
        name: `ffi-${name}`,
        kind: "ffi",
        path: s.path,
        profile: "ffi",
        runs: FFI_RUNS,
        depth: 0,
        ...one,
        matchTest: null,
      });
      continue;
    }
    if (/function\s+invariant_/.test(s.text)) {
      const shards = SHARDS[s.path] ?? DEFAULT_SHARDS;
      const per = Math.ceil(INVARIANT_RUNS / shards);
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
          matchTest: "^invariant_",
        });
    }
    if (!/function\s+testFuzz/.test(s.text)) continue;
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

export function readSources(contractsDir: string): Source[] {
  const out: Source[] = [];
  for (const sub of ["test", "test/ffi"])
    for (const f of readdirSync(join(contractsDir, sub))) {
      if (!f.endsWith(".t.sol")) continue;
      const path = `${sub}/${f}`;
      out.push({ path, text: readFileSync(join(contractsDir, path), "utf8") });
    }
  return out;
}

if (import.meta.main) {
  const m = releaseMatrix(readSources(join(import.meta.dir, "..", "..", "contracts")));
  if (process.argv.includes("--json")) console.log(JSON.stringify({ name: m.map((e) => e.name) }));
  else for (const e of m) console.log(`${e.name}\t${e.path}\t${e.runs} x ${e.depth || "-"}`);
}
