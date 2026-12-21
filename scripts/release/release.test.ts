import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type Entry,
  EXCLUDED,
  FUZZ_RUNS,
  INVARIANT_RUNS,
  matrixGaps,
  readSources,
  releaseMatrix,
} from "./matrix.ts";
import { forgeCommand, parseForgeJson, type Result, verifyForge } from "./run-suite.ts";
import { duration, rows, suiteTotals, validate } from "./summarize.ts";

const sources = [
  {
    path: "test/PoolInvariant.t.sol",
    text: "/// forge-config: default.invariant.runs = 32\n/// forge-config: default.invariant.depth = 100\n/// forge-config: release.invariant.runs = 5000\n/// forge-config: release.invariant.depth = 200\nfunction invariant_solvent() public {}",
  },
  {
    path: "test/FeeRouter.t.sol",
    text: "function testFuzz_split(uint256 a) public {}\nfunction test_x() public {}",
  },
  { path: "test/Smoke.t.sol", text: "function test_x() public {}" },
  { path: "test/ffi/LMSRReference.t.sol", text: "function testFuzz_cost_vs_reference() public {}" },
  { path: "test/fork/OracleFork.t.sol", text: "function testFuzz_never() public {}" },
];

describe("release matrix (D5)", () => {
  const m = releaseMatrix(sources);
  test("every invariant suite is sharded to 50,000 runs × 200 in total", () => {
    const inv = m.filter((e) => e.kind === "invariant");
    expect(inv).toHaveLength(10);
    expect(inv.reduce((a, e) => a + e.runs, 0)).toBeGreaterThanOrEqual(INVARIANT_RUNS);
    expect(new Set(inv.map((e) => e.depth))).toEqual(new Set([200]));
    expect(inv[0]?.name).toBe("inv-PoolInvariant-1");
  });
  test("fuzz files at 100,000, ffi at 10,000 under the ffi profile, fork suites left out", () => {
    expect(m.find((e) => e.name === "fuzz-FeeRouter")).toMatchObject({
      runs: FUZZ_RUNS,
      matchTest: "^testFuzz",
    });
    expect(m.find((e) => e.name === "ffi-LMSRReference")).toMatchObject({
      runs: 10_000,
      profile: "ffi",
    });
    expect(m.some((e) => e.path.startsWith("test/fork/"))).toBe(false);
    expect(m.some((e) => e.path === "test/Smoke.t.sol")).toBe(false);
  });
  test("forge env: the release profile with the shard's runs; the seed is added by the runner", () => {
    const inv = m.find((e) => e.kind === "invariant");
    if (!inv) throw new Error("no invariant entry");
    expect(forgeCommand(inv)).toEqual({
      argv: [
        "forge",
        "test",
        "--match-path",
        "test/PoolInvariant.t.sol",
        "-vv",
        "--match-test",
        "^invariant",
      ],
      env: {
        FOUNDRY_PROFILE: "release",
        FOUNDRY_INVARIANT_RUNS: "5000",
        FOUNDRY_INVARIANT_DEPTH: "200",
      },
    });
  });
});

describe("release summary", () => {
  const r = (over: Partial<Result>): Result => ({
    name: "inv-PoolInvariant-1",
    kind: "invariant",
    path: "test/PoolInvariant.t.sol",
    label: "candidate",
    commit: "0123456789abcdef",
    runs: 5000,
    depth: 200,
    shard: 1,
    shards: 10,
    seed: "0xabc",
    seconds: 3725,
    result: "pass",
    date: "2026-12-22",
    observedRuns: 5000,
    observedDepth: 200,
    tests: 1,
    overridden: false,
    errors: [],
    ...over,
  });
  test("rows carry commit, suite, shard, runs × depth, seed, wall time and result", () => {
    expect(rows([r({})])).toEqual([
      "| 2026-12-22 | candidate | 0123456789 | test/PoolInvariant.t.sol | 1/10 | 5,000 × 200 | `0xabc` | 1 h 02 min | pass |",
    ]);
  });
  test("a suite below 50,000 runs in total, or with a failed shard, is not ok", () => {
    expect(suiteTotals([r({})]).ok).toBe(false);
    const all = Array.from({ length: 10 }, (_, i) => r({ shard: i + 1 }));
    expect(suiteTotals(all)).toEqual({
      lines: ["- test/PoolInvariant.t.sol (invariant): 50,000 runs × 200 in 10 jobs, all pass"],
      ok: true,
    });
    expect(suiteTotals([...all.slice(1), r({ result: "fail" })]).ok).toBe(false);
  });
  test("durations", () => {
    expect(duration(59)).toBe("59 s");
    expect(duration(725)).toBe("12 min 05 s");
    expect(duration(3725)).toBe("1 h 02 min");
  });
});

describe("matrix completeness (I3, C1)", () => {
  const real = readSources(join(import.meta.dir, "..", "..", "contracts"));
  const matrix = releaseMatrix(real);
  test("the real test tree has no gaps and no cap that would undercut release strength", () => {
    expect(matrixGaps(real, matrix)).toEqual([]);
    expect(real.some((s) => s.path.startsWith("test/ffi/"))).toBe(true);
    expect(Object.keys(EXCLUDED).sort()).toEqual(["test/fork/", "test/replay/"]);
  });
  test("a default cap without a release override is reported, once overridden it is not", () => {
    const capped = {
      path: "test/X.t.sol",
      text: "/// forge-config: default.fuzz.runs = 200\nfunction testFuzz_a(uint256 a) public {}",
    };
    expect(matrixGaps([capped], releaseMatrix([capped]))).toEqual([
      "test/X.t.sol: inline default.fuzz.runs = 200 also applies under the release profile; add a release.fuzz.runs override",
    ]);
    const fixed = {
      ...capped,
      text: `/// forge-config: release.fuzz.runs = 100000\n${capped.text}`,
    };
    expect(matrixGaps([fixed], releaseMatrix([fixed]))).toEqual([]);
  });
  test("an invariant or fuzz file outside the matrix must be excluded, a wrongly named fuzz test is reported", () => {
    const lost = { path: "test/sub/Y.t.sol", text: "function invariant_a() public {}" };
    expect(matrixGaps([lost], [])).toHaveLength(1);
    const odd = {
      path: "test/Z.t.sol",
      text: "function testFuzz_a(uint256 a) public {}\nfunction test_b(uint256 b) public {}",
    };
    expect(matrixGaps([odd], releaseMatrix([odd]))[0]).toContain("test_b takes parameters");
  });
  test("invariant shards follow the inline release value", () => {
    const pool = matrix.filter((e) => e.path === "test/PoolInvariant.t.sol");
    expect(pool.reduce((a, e) => a + e.runs, 0)).toBeGreaterThanOrEqual(INVARIANT_RUNS);
  });
  test("the oracle property suites run at release strength (M8s)", () => {
    const inv = matrix.filter((e) => e.path === "test/SettlementOracleInvariant.t.sol");
    expect(inv.map((e) => e.name)).toEqual(
      [1, 2, 3, 4, 5].map((k) => `inv-SettlementOracleInvariant-${k}`),
    );
    expect(new Set(inv.map((e) => `${e.runs} x ${e.depth}`))).toEqual(new Set(["10000 x 200"]));
    expect(matrix.filter((e) => e.path === "test/SettlementOracleProps.t.sol")).toMatchObject([
      { name: "fuzz-SettlementOracleProps", runs: FUZZ_RUNS, matchTest: "^testFuzz" },
    ]);
  });
});

describe("forge report check (C1)", () => {
  const e: Entry = {
    name: "inv-P-1",
    kind: "invariant",
    path: "test/P.t.sol",
    profile: "release",
    runs: 10,
    depth: 20,
    shard: 1,
    shards: 1,
    matchTest: "^invariant",
  };
  const inv = (runs: number, calls: number, status = "Success") => ({
    status,
    kind: { Invariant: { runs, calls } },
  });
  const rep = (tests: Record<string, unknown>) =>
    ({ "test/P.t.sol:P": { test_results: tests } }) as never;
  test("matching runs and depth pass and are observed", () => {
    expect(verifyForge(e, rep({ "invariant_a()": inv(10, 200) }))).toEqual({
      errors: [],
      tests: 1,
      observedRuns: 10,
      observedDepth: 20,
    });
  });
  test("a capped run, a shallower depth, no test and a failure are all errors", () => {
    expect(verifyForge(e, rep({ "invariant_a()": inv(5, 100) })).errors).toEqual([
      "runs observed 5, expected 10",
    ]);
    expect(verifyForge(e, rep({ "invariant_a()": inv(10, 100) })).errors).toEqual([
      "depth observed 10, expected 20",
    ]);
    expect(verifyForge(e, rep({})).errors[0]).toContain("no test ran");
    expect(verifyForge(e, rep({ "invariant_a()": inv(10, 200, "Failure") })).errors[0]).toContain(
      "Failure",
    );
  });
  test("fuzz runs are compared too, and the report is the last JSON line", () => {
    const f: Entry = { ...e, kind: "fuzz", runs: 100, depth: 0, matchTest: "^testFuzz" };
    expect(
      verifyForge(
        f,
        rep({ "testFuzz_a(uint256)": { status: "Success", kind: { Fuzz: { runs: 200 } } } }),
      ).errors,
    ).toEqual(["runs observed 200, expected 100"]);
    expect(Object.keys(parseForgeJson('Compiling\n{"a":{}}\n'))).toEqual(["a"]);
    expect(() => parseForgeJson("nothing")).toThrow();
  });
});

describe("release run validation (I2)", () => {
  const exp = releaseMatrix(sources).filter((e) => e.kind !== "ffi" || true);
  const good = (e: Entry): Result => ({
    name: e.name,
    kind: e.kind,
    path: e.path,
    label: "candidate",
    commit: "abc",
    runs: e.runs,
    depth: e.depth,
    shard: e.shard,
    shards: e.shards,
    seed: "0x1",
    seconds: 5,
    result: "pass",
    date: "2026-12-22",
    observedRuns: e.runs,
    observedDepth: e.depth,
    tests: 1,
    overridden: false,
    errors: [],
  });
  const all = () => exp.map(good);
  test("a complete run is valid", () => expect(validate(all(), exp)).toEqual([]));
  test("empty, missing, duplicate and unknown results", () => {
    expect(validate([], exp)[0]).toContain("no result files");
    expect(validate(all().slice(1), exp)[0]).toContain("no result");
    expect(validate([...all(), good(exp[0] as Entry)], exp)[0]).toContain("2 results");
    expect(validate([...all(), { ...good(exp[0] as Entry), name: "ghost" }], exp)[0]).toContain(
      "not in the release matrix",
    );
  });
  test("wrong strength, failure, override, NaN, mixed commits", () => {
    const set = (i: number, over: Partial<Result>) =>
      all().map((r, j) => (j === i ? { ...r, ...over } : r));
    expect(validate(set(0, { runs: 1 }), exp)[0]).toContain("runs is 1");
    expect(validate(set(0, { observedRuns: 1 }), exp)[0]).toContain("forge ran 1 runs");
    expect(validate(set(0, { shards: 9 }), exp)[0]).toContain("shards is 9");
    expect(validate(set(0, { result: "fail" }), exp)[0]).toContain(": fail");
    expect(validate(set(0, { overridden: true }), exp)[0]).toContain("override");
    expect(validate(set(0, { tests: 0 }), exp)[0]).toContain("no test ran");
    expect(validate(set(0, { seconds: Number.NaN }), exp)[0]).toContain("invalid field seconds");
    expect(validate(set(0, { commit: "def" }), exp).join()).toContain("different commits");
    const fz = exp.findIndex((e) => e.kind === "fuzz");
    expect(validate(set(fz, { observedRuns: 200 }), exp)[0]).toContain("forge ran 200");
  });
});
