import { describe, expect, test } from "bun:test";
import { FUZZ_RUNS, INVARIANT_RUNS, releaseMatrix } from "./matrix.ts";
import { forgeCommand, type Result } from "./run-suite.ts";
import { duration, rows, suiteTotals } from "./summarize.ts";

const sources = [
  { path: "test/PoolInvariant.t.sol", text: "function invariant_solvent() public {}" },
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
        "^invariant_",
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
