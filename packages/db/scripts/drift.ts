// Fails when src/schema no longer matches the committed migrations (drizzle-kit would write a new one).
// drizzle-kit runs against a temporary copy of drizzle/, so nothing in the working tree is touched.
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";

const PKG = join(import.meta.dir, "..");
// drizzle-kit prefixes the output directory with "./", so it must be a relative path: the copy lives in the package
// (git-ignored) and is always removed.
const tmp = mkdtempSync(join(PKG, ".drift-"));
let failure: string | undefined;
try {
  const out = join(tmp, "drizzle");
  cpSync(join(PKG, "drizzle"), out, { recursive: true });
  const gen = Bun.spawnSync(
    [
      "bunx",
      "--bun",
      "drizzle-kit",
      "generate",
      "--dialect",
      "postgresql",
      "--schema",
      "./src/schema/index.ts",
      "--out",
      relative(PKG, out),
      "--name",
      "drift",
    ],
    { cwd: PKG, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 120_000 },
  );
  if (gen.exitCode !== 0)
    failure = `drizzle-kit failed (exit ${gen.exitCode}):\n${gen.stdout.toString()}${gen.stderr.toString()}`;
  else if (existsSync(out) && readdirSync(out).some((f) => f.endsWith("_drift.sql")))
    failure = "src/schema differs from drizzle/: run drizzle-kit generate and commit the migration";
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
console.log("schema matches the migrations");
