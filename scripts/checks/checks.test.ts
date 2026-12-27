import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nginxHeaders } from "../../apps/site/security-headers.mjs";
import { DEPLOY_SECONDS, dayForReset, listableDay } from "../../infra/shared-host/listable-day.ts";
import { etToUtcSeconds } from "../../packages/core/src/calendar/nyse.ts";
import { apiCopyHits, copyStrings } from "./check-api-copy.ts";
import { bannedIn } from "./check-banned-words.ts";
import {
  COVERAGE_COMMAND,
  coverageByFile,
  coverageCommandErrors,
  coverageOf,
  exceptionErrors,
  expectedSources,
  gate,
  parseExceptions,
  perFileFailures,
  sourceErrors,
} from "./check-coverage.ts";
import { imageErrors, tsDepErrors, workspacePackages } from "./check-deps.ts";
import { multiplierViolations } from "./check-multiplier.ts";
import { copyHits } from "./check-site-copy.ts";
import {
  disableCommentErrors,
  enclosingFunction,
  foundryConfigErrors,
  parseTriage,
  SLITHER_ARGS,
  SLITHER_CONTRACTS,
  slitherConfigErrors,
  slitherCountErrors,
  slitherEnv,
  slitherFindings,
  staleRows,
  triageDatabaseErrors,
  triageErrors,
  triageFileErrors,
  untriaged,
  WAKE_ARGS,
  wakeConfigErrors,
  wakeEnv,
  wakeFindings,
} from "./check-static.ts";
import { isBunTest, notInCi, testedPaths, unlistedTests } from "./check-test-list.ts";

test("the ruleset that infra/README.md asks for names every job of ci", () => {
  const root = join(import.meta.dir, "../..");
  const [, jobs = ""] = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8").split(
    "\njobs:\n",
  );
  const names = [...jobs.matchAll(/^ {2}([a-z][a-z0-9-]*):$/gm)].map(([, name]) => name);
  expect(names.length).toBeGreaterThan(9);
  const readme = readFileSync(join(root, "infra/README.md"), "utf8");
  const [, listed = ""] = /jobs of `ci` as required status checks \((.*?)\)/.exec(readme) ?? [];
  expect([...listed.matchAll(/`([^`]+)`/g)].map(([, name]) => name).sort()).toEqual(names.sort());
});

describe("test list", () => {
  const scripts = {
    "test:ts":
      "bun test scripts/checks packages/core apps/a/test/unit && bun test packages/db/test --timeout 120000",
    "services:test": "bun test packages/db/test apps/a/test/db --timeout 600000",
    lint: "biome check apps/b/test",
  };

  test("reads the folders of every `bun test` in a script, without flags and their values", () => {
    expect(testedPaths(scripts["test:ts"])).toEqual([
      "scripts/checks",
      "packages/core",
      "apps/a/test/unit",
      "packages/db/test",
    ]);
    expect(testedPaths(scripts.lint)).toEqual([]);
  });

  test("names the tests that no root script runs", () => {
    const listed = [
      "scripts/checks/checks.test.ts",
      "packages/core/test/x.test.ts",
      "packages/db/test/db.test.ts",
      "apps/a/test/unit/deep/y.test.tsx",
      "apps/a/test/db/z.test.ts",
    ];
    expect(unlistedTests(scripts, listed)).toEqual([]);
    const missing = [
      "apps/b/test/unit/new.test.ts", // a workspace nobody listed
      "apps/b/test/new.test.ts",
      "apps/a/test/unit2/new.test.ts", // a folder that only starts like a listed one
      "apps/b/test/db/new.test.ts", // a database test without a script
    ];
    expect(unlistedTests(scripts, [...listed, ...missing])).toEqual(missing);
  });

  test("a unit test that only another script runs is missing from test:ts", () => {
    const s = { "test:ts": "bun test packages/core", "services:test": "bun test apps/a/test/unit" };
    expect(unlistedTests(s, ["apps/a/test/unit/y.test.ts"])).toHaveLength(1);
  });

  test("CI must run every root script with tests, not a list of its own", () => {
    const step = (name: string) => `      - run: bun run ${name}\n`;
    const ci = `    steps:\n${step("test:ts")}${step("services:test")}${step("site:e2e")}`;
    expect(notInCi(scripts, ci)).toEqual([]);
    expect(notInCi(scripts, `${step("test:ts")}${step("site:e2e")}`)).toEqual(["services:test"]);
    expect(notInCi(scripts, "      - run: bun test scripts/checks packages\n")).toEqual([
      "test:ts",
      "services:test",
      "site:e2e",
    ]);
    // A comment, or a script whose name only starts the same, runs nothing.
    expect(notInCi({ a: "bun test x" }, `      # - run: bun run a\n${step("a:b")}`)).toContain("a");
  });

  test("this repository's own suites are all among them", () => {
    const root = JSON.parse(
      readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8"),
    );
    expect(notInCi(root.scripts, "").sort()).toEqual([
      "backup:test",
      "keeper:e2e",
      "launch:e2e",
      "mcp:e2e",
      "services:e2e",
      "services:test",
      "site:e2e",
      "test:ts",
      "testnet:e2e",
    ]);
  });

  test("every file name that `bun test` picks up counts, except the Playwright specs", () => {
    for (const ext of ["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"])
      for (const name of ["x.test", "x_test", "x.spec", "x_spec"])
        expect(isBunTest(`apps/a/test/unit/${name}.${ext}`)).toBe(true);
    for (const f of [
      "apps/site/test/e2e/smoke.spec.ts",
      "apps/a/src/test.ts",
      "apps/a/src/latest.ts",
      "apps/a/test/x.test.json",
      "contracts/test/X.t.sol",
    ])
      expect(isBunTest(f)).toBe(false);
    expect(isBunTest("apps/site/test/unit/x.spec.ts")).toBe(true);
  });
});

describe("listable day (deploy.sh, before a devnet reset)", () => {
  // Monday 2026-12-21 closes at 16:00 ET, Thursday 24 at 13:00; Friday 25 is a holiday.
  const day = (now: number) => listableDay(now)?.iso ?? null;

  test("a trading day until an hour before its session, then none until that session closes", () => {
    expect(day(etToUtcSeconds("2026-12-21", 8, 0))).toBe("2026-12-21");
    expect(day(etToUtcSeconds("2026-12-21", 8, 30) - 1)).toBe("2026-12-21");
    expect(day(etToUtcSeconds("2026-12-21", 8, 30))).toBeNull();
    expect(day(etToUtcSeconds("2026-12-21", 16, 0) - 1)).toBeNull();
    expect(day(etToUtcSeconds("2026-12-21", 16, 0))).toBe("2026-12-22");
  });

  test("an early close moves the window; a weekend or a holiday lists the next session", () => {
    expect(day(etToUtcSeconds("2026-12-24", 8, 30) - 1)).toBe("2026-12-24");
    expect(day(etToUtcSeconds("2026-12-24", 8, 30))).toBeNull();
    expect(day(etToUtcSeconds("2026-12-24", 13, 0) - 1)).toBeNull();
    expect(day(etToUtcSeconds("2026-12-24", 13, 0))).toBe("2026-12-28");
    expect(day(etToUtcSeconds("2026-12-26", 12, 0))).toBe("2026-12-28");
  });

  test("a reset needs a day when it starts and when the deploy ends", () => {
    const cutoff = etToUtcSeconds("2026-12-21", 8, 30);
    expect(dayForReset(cutoff - DEPLOY_SECONDS - 1)?.iso).toBe("2026-12-21");
    expect(dayForReset(cutoff - DEPLOY_SECONDS)).toBeNull();
    expect(dayForReset(etToUtcSeconds("2026-12-21", 15, 55))).toBeNull();
    expect(dayForReset(etToUtcSeconds("2026-12-21", 16, 0))?.iso).toBe("2026-12-22");
  });
});

describe("multiplier rule (I11)", () => {
  test("flags multiplier arithmetic in every file", () => {
    expect(
      multiplierViolations("src/X.sol", "uint256 p = price * uiMultiplier / 1e18;"),
    ).toHaveLength(1);
    expect(multiplierViolations("src/X.sol", "x = a / day.multiplierSnapshot;")).toHaveLength(1);
    // The library that once restated a close by the change of the multiplier (settlement spec C32) has no exemption.
    expect(
      multiplierViolations(
        "src/lib/PriceMath.sol",
        "return price8 * multiplierNow / multiplierThen;",
      ),
    ).toHaveLength(1);
  });
  test("flags evasive forms", () => {
    for (const l of [
      "price*uiMultiplier/1e18",
      "FixedPointMathLib.mulDiv(price, uiMultiplier, 1e18)",
      "price.mulWad(day.multiplierSnapshot)",
      "p ** mult",
    ])
      expect(multiplierViolations("src/X.sol", l)).toHaveLength(1);
  });
  test("allows assignments, comparisons and comments", () => {
    expect(multiplierViolations("src/X.sol", "day.multiplierSnapshot = mult;")).toHaveLength(0);
    expect(
      multiplierViolations("src/X.sol", "if (t.newUIMultiplier() != mult) revert X();"),
    ).toHaveLength(0);
    expect(multiplierViolations("src/X.sol", "// price * multiplier / 1e18")).toHaveLength(0);
  });
});

describe("banned words", () => {
  test("splits identifiers and finds banned words", () => {
    expect(bannedIn("function placeBet() external {}")).toEqual(["bet"]);
    expect(bannedIn('const label = "Expected yield";')).toEqual(["yield"]);
    expect(bannedIn("uint256 betweenTicks; // alphabet")).toEqual([]);
    expect(bannedIn('error RiskFree(); string s = "binary option";')).toEqual([
      "risk-free",
      "binary option",
    ]);
  });
});

describe("coverage", () => {
  test("sums src files only", () => {
    const lcov = [
      "SF:src/A.sol",
      "LF:10",
      "LH:10",
      "BRF:4",
      "BRH:4",
      "end_of_record",
      "SF:test/mocks/M.sol",
      "LF:10",
      "LH:0",
      "BRF:2",
      "BRH:0",
      "end_of_record",
      "SF:src/vendor/V.sol",
      "LF:5",
      "LH:0",
      "end_of_record",
    ].join("\n");
    expect(coverageOf(lcov)).toEqual({ lines: 1, branches: 1, files: ["src/A.sol"] });
  });

  const rec = (sf: string, lf: number, lh: number, brf: number, brh: number) =>
    [`SF:${sf}`, `LF:${lf}`, `LH:${lh}`, `BRF:${brf}`, `BRH:${brh}`, "end_of_record"].join("\n");

  test("one file under 90% fails even when the total passes", () => {
    const lcov = [rec("src/Big.sol", 1000, 1000, 100, 100), rec("src/Small.sol", 10, 8, 4, 4)].join(
      "\n",
    );
    const total = coverageOf(lcov);
    expect(total.lines).toBeGreaterThan(0.95);
    expect(perFileFailures(coverageByFile(lcov), {})).toEqual([
      "src/Small.sol: lines 80.00% below 90.00%",
    ]);
  });

  const table = (...rows: string[]) =>
    [
      "## Coverage per-file exceptions",
      "",
      "| File | Lines floor (%) | Branches floor (%) | Lines hit/found | Branches hit/found | Reason |",
      "|---|---|---|---|---|---|",
      ...rows,
      "",
      "## Gas",
      "| `src/Other.sol` | 10 | 10 | 1/1 | 1/1 | not in the table |",
    ].join("\n");
  const PRIOR = "| `src/lib/PriorMath.sol` | 90 | 77 | 49/50 | 7/9 | clamps |";

  test("a triaged exception lowers that file's floor only", () => {
    const ex = parseExceptions(table(PRIOR));
    expect(ex).toEqual({
      "src/lib/PriorMath.sol": { lines: 0.9, branches: 0.77, lh: 49, lf: 50, brh: 7, brf: 9 },
    });
    const lcov = [
      rec("src/lib/PriorMath.sol", 50, 49, 9, 7),
      rec("src/Other.sol", 10, 10, 9, 7),
    ].join("\n");
    expect(perFileFailures(coverageByFile(lcov), ex)).toEqual([
      "src/Other.sol: branches 77.78% below 90.00%",
    ]);
    expect(exceptionErrors(coverageByFile(lcov), ex)).toEqual([]);
  });

  test("the floor is 90% inclusive; a row lowers branches only; 6/9 fails under PriorMath's row", () => {
    const at = coverageByFile(rec("src/A.sol", 10, 9, 10, 9));
    expect(perFileFailures(at, {})).toEqual([]);
    const under = coverageByFile(rec("src/A.sol", 100, 89, 10, 9));
    expect(perFileFailures(under, {})).toEqual(["src/A.sol: lines 89.00% below 90.00%"]);
    // the row lowers branches only: the lines floor stays 90
    const ex = parseExceptions(table("| `src/A.sol` | 90 | 50 | 89/100 | 9/10 | x |"));
    expect(perFileFailures(under, ex)).toEqual(["src/A.sol: lines 89.00% below 90.00%"]);
    const six = coverageByFile(rec("src/lib/PriorMath.sol", 50, 49, 9, 6));
    expect(perFileFailures(six, parseExceptions(table(PRIOR)))).toEqual([
      "src/lib/PriorMath.sol: branches 66.67% below 77.00%",
    ]);
  });

  test("a malformed exception floor throws instead of switching the floor off", () => {
    for (const row of [
      "| `src/A.sol` | 90 |  | 1/2 | 1/2 | x |",
      "| `src/A.sol` | 90 | NaN | 1/2 | 1/2 | x |",
      "| `src/A.sol` | 90 | abc | 1/2 | 1/2 | x |",
      "| `src/A.sol` | 90 | 101 | 1/2 | 1/2 | x |",
      "| `src/A.sol` | 90 | -5 | 1/2 | 1/2 | x |",
      "| `src/A.sol` | 90 | 50 | | 1/2 | x |",
      "| `src/A.sol` | 90 | 50 | 3/2 | 1/2 | x |",
    ])
      expect(() => parseExceptions(table(row))).toThrow("triage.md coverage exceptions");
  });

  test("a row for a missing file, a stale row, or changed counts fails", () => {
    const files = coverageByFile(
      [rec("src/A.sol", 10, 10, 10, 10), rec("src/lib/PriorMath.sol", 50, 49, 9, 7)].join("\n"),
    );
    const ex = parseExceptions(
      table(
        PRIOR,
        "| `src/Gone.sol` | 90 | 50 | 1/1 | 1/2 | x |",
        "| `src/A.sol` | 90 | 50 | 10/10 | 10/10 | x |",
      ),
    );
    expect(exceptionErrors(files, ex)).toEqual([
      "src/Gone.sol: exception row for a file that is not in the lcov",
      "src/A.sol: stale exception row, the file is at or above 90.00% on both",
    ]);
    // more uncovered branches than the row pins (8/10 instead of 7/9) fail even above the floor
    const grown = coverageByFile(rec("src/lib/PriorMath.sol", 50, 49, 10, 8));
    expect(exceptionErrors(grown, parseExceptions(table(PRIOR)))).toEqual([
      "src/lib/PriorMath.sol: branches are 8/10, the exception row pins 7/9",
    ]);
  });

  test("an empty or unmatched lcov fails; a tracked source missing from it fails", () => {
    const tracked = [
      "contracts/src/A.sol",
      "contracts/src/lib/B.sol",
      "contracts/src/lib/Constants.sol",
      "contracts/src/interfaces/IA.sol",
      "contracts/src/interfaces/external/IX.sol",
      "contracts/src/vendor/chainlink/V.sol",
      "contracts/src/attest/C.sol",
      "contracts/test/T.t.sol",
    ];
    expect(expectedSources(tracked)).toEqual(["src/A.sol", "src/lib/B.sol", "src/attest/C.sol"]);
    expect(sourceErrors([], ["src/A.sol"])).toEqual([
      "the lcov lists no contracts/src file: an empty report passes nothing",
    ]);
    const files = coverageByFile(rec("src/A.sol", 4, 4, 0, 0));
    expect(sourceErrors(files, expectedSources(tracked))).toEqual([
      "src/lib/B.sol is missing from the lcov: no coverage was measured for it",
      "src/attest/C.sol is missing from the lcov: no coverage was measured for it",
    ]);
    // an lcov of other paths only (everything filtered out) is empty
    expect(coverageByFile(rec("test/T.t.sol", 4, 0, 0, 0))).toEqual([]);
  });

  test("the coverage command is pinned, with anchored exclusions", () => {
    const pkg = readFileSync(
      join(import.meta.dir, "..", "..", "contracts", "package.json"),
      "utf8",
    );
    expect(coverageCommandErrors(pkg)).toEqual([]);
    expect(COVERAGE_COMMAND).toContain("--no-match-coverage '^(test/|script/|src/vendor/)'");
    const loose = JSON.stringify({
      scripts: {
        coverage: COVERAGE_COMMAND.replace(
          "'^(test/|script/|src/vendor/)'",
          "'(test|script|vendor)/'",
        ),
      },
    });
    expect(coverageCommandErrors(loose)).toHaveLength(1);
    expect(coverageCommandErrors("{}")).toHaveLength(1);
  });

  describe("the gate as run", () => {
    const pkg = JSON.stringify({ scripts: { coverage: COVERAGE_COMMAND } });
    const base = { triage: table(PRIOR), tracked: ["contracts/src/A.sol"], packageJson: pkg };

    test("overall below 95% fails first, and a triaged file is marked", () => {
      const lcov = [
        rec("src/A.sol", 100, 94, 10, 10),
        rec("src/lib/PriorMath.sol", 50, 49, 9, 7),
      ].join("\n");
      const r = gate({
        ...base,
        lcov,
        tracked: [...base.tracked, "contracts/src/lib/PriorMath.sol"],
      });
      expect(r.errors[0]).toBe("overall coverage below 95% (Backend §10)");
      expect(
        r.lines.some((l) => l.startsWith("src/lib/PriorMath.sol") && l.endsWith("[triaged floor]")),
      ).toBe(true);
      expect(r.lines.some((l) => l.startsWith("src/A.sol") && !l.includes("triaged"))).toBe(true);
      expect(r.lines.at(-1)).toContain("total: lines");
    });

    test("a clean report passes", () => {
      const r = gate({ ...base, lcov: rec("src/A.sol", 100, 100, 10, 10), triage: "" });
      expect(r.errors).toEqual([]);
    });

    test("the script exits 1 on an empty lcov and prints why", () => {
      const dir = mkdtempSync(join(tmpdir(), "closari-cov-"));
      try {
        writeFileSync(join(dir, "lcov.info"), "");
        const r = Bun.spawnSync(
          ["bun", "run", join(import.meta.dir, "check-coverage.ts"), join(dir, "lcov.info")],
          { cwd: join(import.meta.dir, "..", "..") },
        );
        expect(r.exitCode).toBe(1);
        expect(r.stderr.toString()).toContain("the lcov lists no contracts/src file");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  test("absolute SF paths are reported relative to contracts/", () => {
    const lcov = rec("/home/runner/work/x/contracts/src/A.sol", 4, 4, 0, 0);
    expect(coverageByFile(lcov).map((f) => f.file)).toEqual(["src/A.sol"]);
  });
});

describe("dependency lock: ts and images", () => {
  const lock = { "drizzle-orm": "0.45.4", viem: "2.58.4" };
  test("a declared version must match the lock and be installed at it", () => {
    const pkgs = [
      {
        path: "packages/db/package.json",
        deps: { "drizzle-orm": "0.45.4", viem: "2.58.4" },
        strict: true,
      },
      { path: "apps/site/package.json", deps: { viem: "2.58.3", react: "19.0.0" }, strict: false },
    ];
    expect(tsDepErrors(lock, pkgs, (n) => (n === "viem" ? "2.58.4" : "0.45.3"))).toEqual([
      "apps/site/package.json: viem is 2.58.3, lock has 2.58.4",
      "drizzle-orm: installed 0.45.3, lock has 0.45.4",
    ]);
  });
  test("a strict workspace may not use an unlocked package; workspace packages are exempt", () => {
    const pkgs = [
      {
        path: "apps/api/package.json",
        deps: { hono: "4.13.27", "@closari/core": "workspace:*" },
        strict: true,
      },
    ];
    expect(tsDepErrors(lock, pkgs, () => "0.45.4")).toContain(
      "apps/api/package.json: hono is not in DEPENDENCIES.lock",
    );
  });
  test("the root package is compared with the lock too: scripts/launch takes zod and viem from it", () => {
    const root = workspacePackages().find((p) => p.path === "package.json");
    expect(root?.deps).toMatchObject({ zod: "4.6.7", viem: "2.58.4" });
    expect(tsDepErrors({ zod: "4.6.8" }, root ? [root] : [], () => "4.6.8")).toEqual([
      "package.json: zod is 4.6.7, lock has 4.6.8",
    ]);
  });
  test("each pinned image appears verbatim in its files and no other tag of it does", () => {
    const images = {
      timescale: { ref: "timescale/timescaledb:2.32.3-pg16@sha256:aa", files: ["a.yml", "b.yml"] },
    };
    const files: Record<string, string> = {
      "a.yml": "image: timescale/timescaledb:2.32.3-pg16@sha256:aa",
      "b.yml": "image: timescale/timescaledb:latest-pg16",
    };
    expect(imageErrors(images, (f) => files[f])).toEqual([
      "b.yml: timescale (timescale/timescaledb:2.32.3-pg16@sha256:aa) is missing",
      "b.yml: unpinned timescale/timescaledb reference timescale/timescaledb:latest-pg16",
    ]);
  });
});

describe("site copy check", () => {
  test("flags a word in a string, not in a comment", () => {
    const h = copyHits("a.tsx", 'const x = "Earn more"; // earn');
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ hit: "earn", line: 1 });
  });
  test("flags JSX text", () => {
    expect(copyHits("a.jsx", "const p = <p>No odds here</p>;").map((h) => h.hit)).toEqual(["odds"]);
  });
  test("flags a phrase in a template", () => {
    const src = ["const t = `a rate of return ", "$", "{x}`;"].join("");
    expect(copyHits("a.ts", src).map((h) => h.hit)).toEqual(["rate of return"]);
  });
  test("ignores identifiers and plain code", () => {
    expect(copyHits("a.ts", "function f(){ return 1 }")).toEqual([]);
    expect(copyHits("a.ts", "const returns = 1;")).toEqual([]);
  });
  test("skips className values and module specifiers", () => {
    expect(copyHits("a.tsx", 'const i = <i className="bet" />;')).toEqual([]);
    expect(copyHits("a.ts", 'import x from "./earn";')).toEqual([]);
  });
});

describe("site copy check, hyphens and attributes", () => {
  test("hyphenated and prefixed words hit", () => {
    expect(copyHits("a.ts", 'const a = "high-yield";')[0]?.hit).toBe("yield");
    expect(copyHits("a.ts", 'const a = "no-odds";')[0]?.hit).toBe("odds");
    expect(copyHits("a.ts", 'const a = "$earn";')[0]?.hit).toBe("earn");
    expect(copyHits("a.ts", 'const a = "risk-free";')[0]?.hit).toBe("risk-free");
  });
  test("attribute strings are scanned, className is not", () => {
    expect(copyHits("a.tsx", 'const a = <input placeholder="your odds" />;')).toHaveLength(1);
    expect(copyHits("a.tsx", 'const a = <b aria-label="guaranteed" />;')).toHaveLength(1);
  });
  test("template middle and tail are scanned", () => {
    const src = ["const t = `a ", "$", "{x} partner ", "$", "{y} wagers`;"].join("");
    expect(copyHits("a.ts", src).map((h) => h.hit)).toEqual(["partner", "wagers"]);
  });
});

describe("site copy check, retired wording", () => {
  test("what the Chainlink settlement replaced is refused, across line breaks too", () => {
    for (const phrase of [
      "submitted price",
      "submission window",
      "signed update",
      "move from the open",
      "ninety-six",
      "fallback submission",
    ])
      expect(copyHits("a.js", `const a = "The ${phrase}s of a day";`).map((h) => h.hit)).toEqual([
        phrase,
      ]);
    expect(
      copyHits("a.jsx", "const p = <p>or on the move from\n   the open</p>;").map((h) => h.hit),
    ).toEqual(["move from the open"]);
    expect(copyHits("a.jsx", "const p = <p>Ninety-six daily markets</p>;")).toHaveLength(1);
  });
});

describe("nginxHeaders", () => {
  test("refuses values that are unsafe inside an nginx string", () => {
    for (const v of ['a"b', "a\\b", "a$b"]) expect(() => nginxHeaders({ X: v })).toThrow();
    expect(nginxHeaders({ X: "ok 'v'" })).toBe("add_header X \"ok 'v'\" always;");
  });
});

describe("API copy (Overview §14, full list)", () => {
  test("flags the words the code-wide check leaves out", () => {
    expect(apiCopyHits("Returns the market and its first trade")).toEqual(["returns", "first"]);
    expect(apiCopyHits("Built with our partner, available in the US")).toEqual([
      "partner",
      "available in the us",
    ]);
    expect(apiCopyHits("A void pays every position at the void prices, not at cost.")).toEqual([]);
    expect(apiCopyHits("the closing-auction print")).toEqual(["closing auction"]);
  });
  test("collects copy-file literals and describe() texts only", () => {
    const src =
      'const x = 1; // returns\nexport const M = "Market halted";\nz.string().describe("Returns a thing");';
    expect(copyStrings(src, "apps/api/src/copy/messages.ts")).toEqual([
      "Market halted",
      "Returns a thing",
    ]);
    expect(copyStrings(src, "apps/api/src/procs/x.ts")).toEqual(["Returns a thing"]);
  });
  test("collects procedure descriptions and note strings, so they can fail the check", () => {
    const src = [
      'description: "Returns the first trade",',
      'netPaidNote: "an earning figure",',
      "note: 'guaranteed',",
      'const other = "returns";',
    ].join("\n");
    const found = copyStrings(src, "apps/api/src/procs/x.ts");
    expect(found).toEqual(["Returns the first trade", "an earning figure", "guaranteed"]);
    expect(found.flatMap(apiCopyHits)).toEqual(["returns", "first", "earning", "guaranteed"]);
  });
});

const TRIAGE = [
  "| Tool | Detector / title | Location | Decision | Reason |",
  "|---|---|---|---|---|",
  "| Slither 0.11.6 | `reentrancy-eth` (T1) | `MarketFactory.listDay` | False positive | guarded |",
  "| Wake 5.0.0 | `reentrancy` (T11) | `HousePool.processQueue` | False positive | guarded |",
].join("\n");

const fn = (name: string, contract: string) => ({
  type: "function",
  name,
  type_specific_fields: { parent: { type: "contract", name: contract } },
});

describe("static analysis gate", () => {
  test("parses triage rows: tool, T id, detectors and Contract.function locations", () => {
    expect(parseTriage(TRIAGE)).toEqual([
      {
        id: "T1",
        tool: "Slither",
        detectors: ["reentrancy-eth"],
        locations: ["MarketFactory.listDay"],
        decision: "False positive",
      },
      {
        id: "T11",
        tool: "Wake",
        detectors: ["reentrancy"],
        locations: ["HousePool.processQueue"],
        decision: "False positive",
      },
    ]);
  });

  test("a triaged Slither medium passes; an untriaged one fails; a moved one fails", () => {
    const report = {
      success: true,
      error: null,
      results: {
        detectors: [
          { check: "reentrancy-eth", impact: "High", elements: [fn("listDay", "MarketFactory")] },
          {
            check: "divide-before-multiply",
            impact: "Medium",
            elements: [fn("_open", "MarketFactory")],
          },
          {
            check: "reentrancy-eth",
            impact: "High",
            elements: [fn("listDay", "SettlementOracle")],
          },
          { check: "naming-convention", impact: "Informational", elements: [fn("x", "A")] },
        ],
      },
    };
    const open = untriaged(slitherFindings(report), parseTriage(TRIAGE));
    expect(open.map((f) => `${f.detector}@${f.location}`)).toEqual([
      "divide-before-multiply@MarketFactory._open",
      "reentrancy-eth@SettlementOracle.listDay",
    ]);
  });

  test("a Slither node or variable finding is located at its enclosing function", () => {
    const report = {
      success: true,
      results: {
        detectors: [
          {
            check: "uninitialized-local",
            impact: "Medium",
            elements: [
              {
                type: "variable",
                name: "settled",
                type_specific_fields: { parent: fn("settleMarkets", "SettlementOracle") },
              },
            ],
          },
        ],
      },
    };
    expect(slitherFindings(report)[0]?.location).toBe("SettlementOracle.settleMarkets");
  });

  test("a failed Slither run is an error, not an empty report", () => {
    expect(() => slitherFindings({ success: false, error: "compile failed", results: {} })).toThrow(
      "compile failed",
    );
  });

  test("Wake detections become Contract.function from the source; low impact is ignored", () => {
    const src = [
      "contract HousePool {",
      "    function processQueue(uint256 n) external {",
      "        uint256 a = 1;",
      "        _pay(a);",
      "    }",
      "}",
    ].join("\n");
    const report = [
      {
        detector_name: "reentrancy",
        impact: "medium",
        confidence: "low",
        detection: {
          message: "m",
          location: { relative_path: "src/HousePool.sol", contract: "HousePool", start_line: 4 },
        },
        suppressed: false,
      },
      {
        detector_name: "unused-import",
        impact: "info",
        confidence: "high",
        detection: {
          message: "m",
          location: { relative_path: "src/HousePool.sol", contract: "HousePool", start_line: 1 },
        },
        suppressed: false,
      },
    ];
    const found = wakeFindings(report, () => src);
    expect(found).toEqual([
      {
        tool: "Wake",
        detector: "reentrancy",
        impact: "medium",
        location: "HousePool.processQueue",
        where: "src/HousePool.sol:4",
      },
    ]);
    expect(untriaged(found, parseTriage(TRIAGE))).toEqual([]);
  });

  test("enclosingFunction stops at the contract line", () => {
    const src = "contract A {\n    uint256 x;\n    constructor() {\n        x = 1;\n    }\n}";
    expect(enclosingFunction(src, 4)).toBe("constructor");
    expect(enclosingFunction(src, 2)).toBeNull();
  });

  test("enclosingFunction counts braces: a declaration after a body is at contract level", () => {
    const src = [
      "contract A {",
      "    function f(",
      "        uint256 a",
      "    ) external {",
      '        string memory s = "}{"; // a } in a comment',
      "        if (a == 0) { return; }",
      "    }",
      "    uint256 public afterF;",
      "    /* } */ function g() external;",
      "    uint256 public afterG;",
      "    modifier m() {",
      "        _;",
      "    }",
      "}",
    ].join("\n");
    expect(enclosingFunction(src, 3)).toBe("f");
    expect(enclosingFunction(src, 6)).toBe("f");
    expect(enclosingFunction(src, 7)).toBe("f");
    expect(enclosingFunction(src, 8)).toBeNull();
    expect(enclosingFunction(src, 9)).toBe("g");
    expect(enclosingFunction(src, 10)).toBeNull();
    expect(enclosingFunction(src, 12)).toBe("m");
    expect(enclosingFunction(src, 14)).toBeNull();
  });

  test("the gate refuses every disable comment in contracts/src", () => {
    const text = [
      "contract MarketFactory {",
      "    // slither-disable-next-line reentrancy-eth -- triaged, security/triage.md T1",
      "    function listDay() external {",
      '        a.call(""); // slither-disable-line low-level-calls',
      "        // slither-disable-start incorrect-equality",
      "        // slither-disable-end incorrect-equality",
      "        /* wake-disable-next-line reentrancy */",
      "        // wake-disable",
      "        // wake-enable",
      "        // the M1 pointers are gone",
      "    }",
      "}",
    ].join("\n");
    const at = (n: number) =>
      `src/MarketFactory.sol:${n}: disable comments are not allowed; triage the finding in security/triage.md`;
    expect(disableCommentErrors([{ path: "src/MarketFactory.sol", text }])).toEqual(
      [2, 4, 5, 6, 7, 8, 9].map(at),
    );
    expect(disableCommentErrors([{ path: "src/A.sol", text: "contract A {}" }])).toEqual([]);
  });

  test("only a false-positive or accepted row clears a finding", () => {
    const rows = parseTriage(
      [
        TRIAGE,
        "| Slither 0.11.6 | `unused-return` (T20) | `MarketFactory._open` | Fixed | gone |",
      ].join("\n"),
    );
    const f = {
      tool: "Slither" as const,
      detector: "unused-return",
      impact: "medium" as const,
      location: "MarketFactory._open",
      where: "MarketFactory._open",
    };
    expect(untriaged([f], rows)).toEqual([f]);
  });

  test("a duplicate T id is reported", () => {
    const rows = parseTriage(
      [TRIAGE, "| Slither 0.11.6 | `unused-return` (T1) | `A.f` | False positive | x |"].join("\n"),
    );
    expect(triageErrors(rows)).toEqual(["security/triage.md: T1 is used by more than one row"]);
    expect(triageErrors(parseTriage(TRIAGE))).toEqual([]);
  });

  test("a row with no matching finding is stale, for Slither and Wake, and an empty run fails", () => {
    const rows = parseTriage(TRIAGE);
    const wake = {
      tool: "Wake" as const,
      detector: "reentrancy",
      impact: "high" as const,
      location: "HousePool.processQueue",
      where: "src/HousePool.sol:4",
    };
    const slither = {
      tool: "Slither" as const,
      detector: "reentrancy-eth",
      impact: "high" as const,
      location: "MarketFactory.listDay",
      where: "MarketFactory.listDay",
    };
    expect(staleRows([slither, wake], rows)).toEqual([]);
    expect(staleRows([{ ...slither, location: "MarketFactory._open" }, wake], rows)).toEqual([
      "T1: stale, no Slither reentrancy-eth finding at MarketFactory.listDay",
    ]);
    expect(staleRows([slither, { ...wake, location: "HousePool.deposit" }], rows)).toEqual([
      "T11: stale, no Wake reentrancy finding at HousePool.processQueue",
    ]);
    expect(staleRows([wake], rows)).toEqual([
      "Slither reported no finding at medium or above: a run that analysed nothing looks the same, so this fails",
      "T1: stale, no Slither reentrancy-eth finding at MarketFactory.listDay",
    ]);
    expect(staleRows([slither], rows)).toEqual([
      "Wake reported no finding at medium or above: a run that analysed nothing looks the same, so this fails",
      "T11: stale, no Wake reentrancy finding at HousePool.processQueue",
    ]);
    // A Fixed row is history: it is never stale and never clears a finding.
    const fixed = parseTriage(
      [TRIAGE, "| Slither 0.11.6 | `unused-return` (T20) | `A.f` | Fixed | gone |"].join("\n"),
    );
    expect(staleRows([slither, wake], fixed)).toEqual([]);
  });

  test("a Slither triage file in contracts/ fails the gate", () => {
    const dir = mkdtempSync(join(tmpdir(), "closari-static-"));
    try {
      expect(triageFileErrors(dir)).toEqual([]);
      writeFileSync(join(dir, "slither.db.json"), "[]");
      writeFileSync(join(dir, "export.sarif.sarifexplorer"), "{}");
      expect(triageFileErrors(dir)).toEqual([
        "contracts/slither.db.json exists: Slither reads it as triage and hides findings from this gate; delete it",
        "contracts/export.sarif.sarifexplorer exists: Slither reads it as triage and hides findings from this gate; delete it",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("static analysis gate: pinned analyser settings", () => {
  const contracts = join(import.meta.dir, "..", "..", "contracts");
  const slitherConfig = readFileSync(join(contracts, "slither.config.json"), "utf8");
  const wakeToml = readFileSync(join(contracts, "wake.toml"), "utf8");
  const foundryToml = readFileSync(join(contracts, "foundry.toml"), "utf8");
  const withSlither = (extra: Record<string, unknown>) =>
    JSON.stringify({ ...JSON.parse(slitherConfig), ...extra });
  const swap = (text: string, from: string, to: string) => {
    expect(text).toContain(from);
    return text.replace(from, to);
  };

  test("the committed configs and the runner's command lines pass", () => {
    expect(slitherConfigErrors(slitherConfig)).toEqual([]);
    expect(wakeConfigErrors(wakeToml)).toEqual([]);
    expect(foundryConfigErrors(foundryToml)).toEqual([]);
    expect(SLITHER_ARGS.join(" ")).toBe(
      ". --config-file slither.config.json --json slither.json --fail-none",
    );
    expect(WAKE_ARGS.join(" ")).toBe(
      "detect --export json all --min-impact medium --min-confidence low",
    );
  });

  test("a Slither detector excluded fails", () => {
    const errors = slitherConfigErrors(withSlither({ detectors_to_exclude: "reentrancy-eth" }));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("detectors_to_exclude not allowed (it drops detectors)");
    expect(slitherConfigErrors(withSlither({ detectors_to_run: "unused-return" }))[0]).toContain(
      "detectors_to_run not allowed",
    );
    expect(slitherConfigErrors(withSlither({ exclude_medium: true }))[0]).toContain(
      "exclude_medium not allowed",
    );
  });

  test("Slither include_paths narrowed (or a filter_paths added) fails", () => {
    const narrowed = slitherConfigErrors(
      withSlither({ include_paths: "contracts/src/(?!vendor/|SettlementOracle)" }),
    );
    expect(narrowed).toHaveLength(1);
    expect(narrowed[0]).toContain("include_paths differs from the pinned value");
    expect(slitherConfigErrors(withSlither({ filter_paths: "MarketFactory" }))[0]).toContain(
      "filter_paths not allowed (it drops findings by path)",
    );
  });

  test("a renamed Slither triage database fails", () => {
    expect(slitherConfigErrors(withSlither({ triage_database: "notes.json" }))[0]).toContain(
      "triage_database not allowed (a triage database hides findings)",
    );
    expect(slitherConfigErrors(withSlither({ sarif_triage: "x.sarifexplorer" }))[0]).toContain(
      "sarif_triage not allowed",
    );
    const id = "a".repeat(64);
    expect(
      triageDatabaseErrors([
        { path: "contracts/notes.json", text: JSON.stringify([{ id }]) },
        {
          path: "contracts/deep/old.json",
          text: JSON.stringify([{ description: "Reentrancy in X.f" }]),
        },
        { path: "contracts/findings.sarif", text: "{}" },
        { path: "package.json", text: "{}" },
        { path: "contracts/vectors.json", text: JSON.stringify([[1, 2], { kind: "ABOVE" }]) },
        // outside contracts/: Slither never reads these, so an ordinary fixture is fine
        {
          path: "apps/api/test/fixtures/markets.json",
          text: JSON.stringify([{ id: 1, description: "x" }]),
        },
        { path: "docs/export.sarif", text: "{}" },
      ]),
    ).toEqual([
      "contracts/notes.json: Slither could read this as a triage database (a list of objects with an id or description); triage lives only in security/triage.md",
      "contracts/deep/old.json: Slither could read this as a triage database (a list of objects with an id or description); triage lives only in security/triage.md",
      "contracts/findings.sarif: a Slither triage file is committed; triage lives only in security/triage.md",
    ]);
    // The timelock's proposals: their ids start with 0x, Slither's never do. Everything else in that file still counts.
    const proposals = "contracts/deployments/8453-proposals.json";
    const read = (path: string, entry: object) =>
      triageDatabaseErrors([{ path, text: JSON.stringify([entry]) }]).length;
    expect(read(proposals, { id: `0x${id}`, step: "setup" })).toBe(0);
    expect(read(proposals, { id })).toBe(1);
    expect(read(proposals, { id: `0x${id}`, description: "Reentrancy in X.f" })).toBe(1);
    expect(read("contracts/notes.json", { id: `0x${id}` })).toBe(1);
  });

  test("Slither gets no FOUNDRY_ variable, whatever its case", () => {
    expect(
      slitherEnv({
        PATH: "/bin",
        FOUNDRY_SKIP: "src/MarketFactory.sol",
        foundry_src: "x",
        FOUNDRY_PROFILE: "lite",
        FOUNDRY_LIBS: "[]",
        MY_FOUNDRY_X: "kept",
        UNSET: undefined,
      }),
    ).toEqual({ PATH: "/bin", MY_FOUNDRY_X: "kept", PYTHONIOENCODING: "utf-8" });
  });

  test("foundry.toml keys that decide the file list are pinned", () => {
    const swapKey = (from: string, to: string) => foundryConfigErrors(swap(foundryToml, from, to));
    expect(swapKey('src = "src"', 'src = "src/lib"')).toEqual([
      "contracts/foundry.toml: [profile.default] src differs from the pinned value; it decides which files Slither analyses (pinned in scripts/checks/check-static.ts)",
    ]);
    expect(swapKey('test = "test"', 'test = "src"')[0]).toContain(
      "test differs from the pinned value",
    );
    expect(swapKey('script = "script"', 'script = "src"')[0]).toContain(
      "script differs from the pinned value",
    );
    expect(swapKey('libs = ["lib", "../node_modules"]', 'libs = ["lib"]')[0]).toContain(
      "libs differs from the pinned value",
    );
    expect(swapKey('src = "src"\n', "")[0]).toContain("src is missing");
    expect(swapKey('out = "out"', 'out = "out"\nskip = ["src/MarketFactory.sol"]')).toEqual([
      "contracts/foundry.toml: [profile.default] skip is not allowed (it drops files from the build); it decides which files Slither analyses (pinned in scripts/checks/check-static.ts)",
    ]);
    expect(foundryConfigErrors("[profile.lite.fuzz]\nruns = 1\n")).toEqual([
      "contracts/foundry.toml: [profile.default] is missing",
    ]);
    expect(foundryConfigErrors("= not toml")[0]).toContain("not TOML");
  });

  test("Slither's own contract count must match", () => {
    const line = (n: number) => `. analyzed (${n} contracts with 64 detectors), 40 result(s) found`;
    expect(slitherCountErrors(`noise\n${line(SLITHER_CONTRACTS)}\n`)).toEqual([]);
    expect(slitherCountErrors(line(SLITHER_CONTRACTS - 1))[0]).toContain(
      `slither analysed ${SLITHER_CONTRACTS - 1} contracts, expected ${SLITHER_CONTRACTS}`,
    );
    expect(slitherCountErrors(line(SLITHER_CONTRACTS + 1))).toHaveLength(1);
    expect(slitherCountErrors("no count line")).toEqual([
      'slither printed 0 "analyzed (N contracts with M detectors)" lines, expected 1',
    ]);
  });

  test("a Wake detector excluded (or an only list) fails", () => {
    const excluded = wakeConfigErrors(
      swap(wakeToml, "[detectors]\n", '[detectors]\nexclude = ["reentrancy"]\n'),
    );
    expect(excluded).toHaveLength(1);
    expect(excluded[0]).toContain("detectors.exclude not allowed (it drops detectors)");
    expect(
      wakeConfigErrors(
        swap(wakeToml, "[detectors]\n", '[detectors]\nonly = ["unchecked-return-value"]\n'),
      )[0],
    ).toContain("detectors.only not allowed (it limits the detectors)");
  });

  test("a Wake ignore_paths change fails", () => {
    const errors = wakeConfigErrors(
      swap(
        wakeToml,
        'ignore_paths = ["test", "script", "lib", "src/vendor"]',
        'ignore_paths = ["test", "script", "lib", "src/vendor", "src/lib"]',
      ),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("detectors.ignore_paths differs from the pinned value");
    expect(
      wakeConfigErrors(
        swap(
          wakeToml,
          '"lib", "script", "src/vendor"]',
          '"lib", "script", "src/vendor", "src/FeeRouter.sol"]',
        ),
      )[0],
    ).toContain("detectors.exclude_paths differs from the pinned value");
  });

  test("Wake subconfigs and [detector.*] tables fail", () => {
    const sub = wakeConfigErrors(`subconfigs = ["more.toml"]\n${wakeToml}`);
    expect(sub).toHaveLength(1);
    expect(sub[0]).toContain("subconfigs not allowed (it loads settings from another file)");
    const table = wakeConfigErrors(`${wakeToml}\n[detector.reentrancy]\nexclude = true\n`);
    expect(table).toHaveLength(1);
    expect(table[0]).toContain(
      "detector not allowed (a [detector.*] table changes a detector's options)",
    );
  });

  test("Wake environment variables never reach Wake, nor a global config", () => {
    expect(
      wakeEnv(
        {
          PATH: "/bin",
          WAKE: "/venv/bin/wake",
          WAKE_DETECT_EXCLUDE: "reentrancy",
          wake_detect_only: "unused-import",
          WAKE_DETECTOR_ALL_MIN_CONFIDENCE: "high",
          WAKE_CONFIG: "other.toml",
          _WAKE_COMPLETE: "1",
          XDG_CONFIG_HOME: "/home/x/.config",
          UNSET: undefined,
        },
        "/tmp/empty",
      ),
    ).toEqual({
      PATH: "/bin",
      WAKE: "/venv/bin/wake",
      XDG_CONFIG_HOME: "/tmp/empty",
      PYTHONIOENCODING: "utf-8",
    });
  });
});
