// Fails when src/schema no longer matches the committed migrations (drizzle-kit would write a new one).
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const PKG = join(import.meta.dir, "..");
const gen = Bun.spawnSync(["bunx", "--bun", "drizzle-kit", "generate", "--name", "drift"], {
  cwd: PKG,
  stdout: "pipe",
  stderr: "pipe",
});
const drift = readdirSync(join(PKG, "drizzle")).filter((f) => f.endsWith("_drift.sql"));
if (gen.exitCode !== 0 || drift.length) {
  for (const f of drift) rmSync(join(PKG, "drizzle", f));
  Bun.spawnSync(["git", "checkout", "--", "drizzle/meta"], { cwd: PKG });
  for (const f of readdirSync(join(PKG, "drizzle", "meta")))
    if (
      !Bun.spawnSync(["git", "ls-files", "--error-unmatch", `drizzle/meta/${f}`], { cwd: PKG })
        .success
    )
      rmSync(join(PKG, "drizzle", "meta", f));
  console.error(
    gen.exitCode !== 0
      ? `drizzle-kit failed:\n${gen.stderr.toString()}`
      : "src/schema differs from drizzle/: run drizzle-kit generate and commit the migration",
  );
  process.exit(1);
}
console.log("schema matches the migrations");
