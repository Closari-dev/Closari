// Runs Slither and Wake from scratch in contracts/, then the triage gate (check-static.ts). The old reports are deleted
// first, so a failed run cannot leave a stale report for the gate to read. SLITHER and WAKE name the executables when
// they are not on PATH (Slither 0.11.6 and Wake 5.0.0 need separate virtualenvs: their eth-utils pins conflict).
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const contracts = join(root, "contracts");
const slitherJson = join(contracts, "slither.json");
const wakeJson = join(contracts, ".wake", "detections.json");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function run(cmd: string[]): number {
  console.log(`$ ${cmd.join(" ")}`);
  const r = Bun.spawnSync(cmd, {
    cwd: contracts,
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });
  return r.exitCode ?? 1;
}

for (const p of [slitherJson, wakeJson]) rmSync(p, { force: true });

const slither = process.env.SLITHER ?? "slither";
const s = run([
  slither,
  ".",
  "--config-file",
  "slither.config.json",
  "--json",
  "slither.json",
  "--fail-none",
]);
if (s !== 0) fail(`slither stopped with exit code ${s}`);
if (!existsSync(slitherJson)) fail("slither wrote no slither.json");

// Wake: 0 = no detection, 3 = detections, 2 = solc reported a compile error (no report is written then).
const wake = process.env.WAKE ?? "wake";
const w = run([wake, "detect", "--export", "json", "all", "--min-impact", "medium"]);
if (w === 2) fail("wake: the contracts did not compile (solc errors above)");
if (w !== 0 && w !== 3) fail(`wake stopped with exit code ${w}`);
if (!existsSync(wakeJson)) fail("wake wrote no .wake/detections.json");

const gate = Bun.spawnSync(
  ["bun", "run", join(import.meta.dir, "check-static.ts"), slitherJson, wakeJson],
  { cwd: root, stdout: "inherit", stderr: "inherit" },
);
process.exit(gate.exitCode ?? 1);
