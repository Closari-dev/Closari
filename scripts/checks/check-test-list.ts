// The root script `test:ts` is the one list of unit tests: people run it and CI runs it. A test file that no root
// script reaches, and a root script with tests that CI does not run, would never run: both fail here.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Folders whose tests need a chain, a database or a browser: a root script of their own runs them. */
const OWN_SCRIPT = /\/test\/(db|e2e)\//;

/** The file names that `bun test` picks up. */
const TEST_FILE = /[._](test|spec)\.[cm]?[jt]sx?$/;
/** Playwright's specs: the root script `site:e2e` runs them. */
const PLAYWRIGHT = /^apps\/site\/test\/e2e\/[^/]+\.spec\.ts$/;
const PLAYWRIGHT_SCRIPT = "site:e2e";
export const isBunTest = (f: string): boolean => TEST_FILE.test(f) && !PLAYWRIGHT.test(f);

/** The paths that a package.json script gives to `bun test`. */
export function testedPaths(script: string): string[] {
  return script
    .split("&&")
    .map((command) => command.trim().split(/\s+/))
    .filter(([bin, sub]) => bin === "bun" && sub === "test")
    .flatMap((words) => words.slice(2).filter((w) => !/^(--.*|\d+)$/.test(w)));
}

/** The test files (paths from the root) that no root script runs: a unit test counts only when `test:ts` runs it. */
export function unlistedTests(scripts: Record<string, string>, files: string[]): string[] {
  const under = (paths: string[], f: string) => paths.some((p) => f === p || f.startsWith(`${p}/`));
  const unit = testedPaths(scripts["test:ts"] ?? "");
  const all = Object.values(scripts).flatMap(testedPaths);
  return files.filter((f) => !under(OWN_SCRIPT.test(f) ? all : unit, f));
}

/** The root scripts with tests that no CI step runs by name. */
export function notInCi(scripts: Record<string, string>, ci: string): string[] {
  const steps = new Set([...ci.matchAll(/^\s*- run: bun run (\S+)\s*$/gm)].map((m) => m[1]));
  const withTests = Object.keys(scripts).filter((n) => testedPaths(scripts[n] ?? "").length > 0);
  return [...new Set([...withTests, PLAYWRIGHT_SCRIPT])].filter((n) => !steps.has(n));
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..", "..");
  // Tracked files and new ones that are not ignored; submodules and node_modules stay out.
  const git = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard"], { cwd: root });
  const files = [...new Set(git.stdout.toString().split("\n").filter(isBunTest))];
  if (git.exitCode !== 0 || files.length === 0) {
    console.error("test list: git listed no test files");
    process.exit(1);
  }
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const errors = unlistedTests(scripts, files).map((f) => `${f}: no root script runs it`);
  const ci = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");
  for (const name of notInCi(scripts, ci))
    errors.push(`.github/workflows/ci.yml: no step runs \`bun run ${name}\``);
  if (errors.length) {
    console.error(`test list:\n${errors.join("\n")}`);
    process.exit(1);
  }
  console.log(`test list complete (${files.length} test files)`);
}
