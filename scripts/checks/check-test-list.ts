// The root script `test:ts` is the one list of unit tests: people run it and CI runs it. A test file that no root
// script reaches would never run, so it fails here.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Folders whose tests need a chain, a database or a browser: a root script of their own runs them. */
const OWN_SCRIPT = /\/test\/(db|e2e)\//;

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

/** Whether a CI job runs the root script, not a list of its own. */
export const ciRunsTheList = (ci: string): boolean => /^\s*- run: bun run test:ts\s*$/m.test(ci);

if (import.meta.main) {
  const root = join(import.meta.dir, "..", "..");
  // Tracked files and new ones that are not ignored; submodules and node_modules stay out.
  const git = Bun.spawnSync(
    ["git", "ls-files", "-co", "--exclude-standard", "*.test.ts", "*.test.tsx"],
    { cwd: root },
  );
  const files = [...new Set(git.stdout.toString().split("\n").filter(Boolean))];
  if (git.exitCode !== 0 || files.length === 0) {
    console.error("test list: git listed no test files");
    process.exit(1);
  }
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const errors = unlistedTests(scripts, files).map((f) => `${f}: no root script runs it`);
  if (!ciRunsTheList(readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8")))
    errors.push(".github/workflows/ci.yml: no step runs `bun run test:ts`");
  if (errors.length) {
    console.error(`test list:\n${errors.join("\n")}`);
    process.exit(1);
  }
  console.log(`test list complete (${files.length} test files)`);
}
